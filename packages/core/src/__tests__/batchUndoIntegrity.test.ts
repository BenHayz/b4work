import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";

describe("Batch Undo & Redo integrity regressions", () => {
  let core: B4WorkCore;
  let clockMs: number;

  beforeEach(() => {
    clockMs = new Date(2026, 11, 26, 10, 0, 0).getTime();
    core = new B4WorkCore(":memory:", {
      clock: () => new Date(clockMs),
    });
  });

  afterEach(() => {
    core.close();
  });

  const advanceMs = (ms: number) => {
    clockMs += ms;
  };

  const readFocusRaw = (id: string) =>
    core.conn.db
      .prepare(
        `SELECT status, actual_minutes AS actualMinutes, ended_at AS endedAt,
                paused_at AS pausedAt, paused_ms AS pausedMs, note, deleted_at AS deletedAt
         FROM focus_sessions WHERE id = ?`,
      )
      .get(id) as
      | {
          status: string;
          actualMinutes: number;
          endedAt: string | null;
          pausedAt: string | null;
          pausedMs: number;
          note: string;
          deletedAt: string | null;
        }
      | undefined;

  const readItemCycleIdRaw = (id: string) =>
    (
      core.conn.db.prepare("SELECT cycle_id FROM items WHERE id = ?").get(id) as
        | { cycle_id: string | null }
        | undefined
    )?.cycle_id ?? null;

  const readCycleRaw = (id: string) => {
    const row = core.conn.db
      .prepare("SELECT status, finished_summary_json FROM cycles WHERE id = ?")
      .get(id) as { status: string; finished_summary_json: string | null } | undefined;
    if (!row) return null;
    return {
      status: row.status,
      finishedSummary: row.finished_summary_json
        ? (JSON.parse(row.finished_summary_json) as Record<string, unknown>)
        : null,
    };
  };

  describe("1. Focus session lifecycle transitions are atomic and enforce active-session guards", () => {
    it("prevents split-brain running + pausedAt when batch focus.paused conflicts on pausedAt", () => {
      const item = core.createItem({ title: "Other task", priority: "none" });
      const session = core.startFocusSession({ label: "Deep work", plannedMinutes: 25 });
      advanceMs(60_000);

      const batchId = "focus-pause-batch";
      core.updateItem(item.id, { priority: "high" }, { batchId });
      core.pauseFocusSession(session.id, { batchId });
      const firstPausedAt = readFocusRaw(session.id)?.pausedAt;
      expect(firstPausedAt).toBeTruthy();

      // Later user resumes and pauses again at a new timestamp
      advanceMs(60_000);
      core.resumeFocusSession(session.id);
      advanceMs(60_000);
      core.pauseFocusSession(session.id);
      const secondPausedAt = readFocusRaw(session.id)?.pausedAt;
      expect(secondPausedAt).not.toBe(firstPausedAt);

      // Preview & undoBatch skip focus.paused completely rather than emitting revert_partial on status
      const preview = core.previewUndoBatch(batchId);
      expect(preview.undoableCount).toBe(1);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.id).toBe(session.id);
      expect(preview.skipped[0]?.partiallyReverted).toBe(false);

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(1);
      expect(undone.skipped).toHaveLength(1);
      expect(core.getItem(item.id)?.priority).toBe("none");

      const after = readFocusRaw(session.id);
      expect(after?.status).toBe("paused");
      expect(after?.pausedAt).toBe(secondPausedAt);
      expect(after?.pausedMs).toBe(60_000);
    });

    it("prevents erasing pausedMs when batch focus.resumed conflicts on later pause (including same-timestamp)", () => {
      const item = core.createItem({ title: "Companion", priority: "none" });
      const session = core.startFocusSession({ label: "Write docs", plannedMinutes: 25 });
      advanceMs(60_000);
      core.pauseFocusSession(session.id);
      const pausedAt1 = readFocusRaw(session.id)?.pausedAt;

      advanceMs(120_000);
      const batchId = "focus-resume-batch";
      core.updateItem(item.id, { priority: "high" }, { batchId });
      core.resumeFocusSession(session.id, { batchId });
      expect(readFocusRaw(session.id)?.pausedMs).toBe(120_000);

      // User pauses again later (status returns to "paused" matching before, pausedAt conflicts, pausedMs matches after)
      advanceMs(60_000);
      core.pauseFocusSession(session.id);
      const pausedAt2 = readFocusRaw(session.id)?.pausedAt;
      expect(pausedAt2).not.toBe(pausedAt1);

      const preview = core.previewUndoBatch(batchId);
      expect(preview.undoableCount).toBe(1);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.id).toBe(session.id);
      expect(preview.skipped[0]?.partiallyReverted).toBe(false);

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(1);
      expect(core.getItem(item.id)?.priority).toBe("none");

      const after = readFocusRaw(session.id);
      expect(after?.status).toBe("paused");
      expect(after?.pausedAt).toBe(pausedAt2);
      expect(after?.pausedMs).toBe(120_000);

      // Also verify same-timestamp pause cannot emit revert_partial for pausedMs alone
      const session2 = core.completeFocusSession({ id: session.id, actualMinutes: 10 });
      expect(session2.status).toBe("completed");
      const s2 = core.startFocusSession({ label: "Same-clock check", plannedMinutes: 25 });
      advanceMs(30_000);
      core.pauseFocusSession(s2.id);
      const frozenPausedAt = readFocusRaw(s2.id)?.pausedAt ?? null;
      advanceMs(90_000);
      const batch2 = "focus-resume-same-ts";
      core.resumeFocusSession(s2.id, { batchId: batch2 });
      // Pause again and force identical pausedAt timestamp to simulate frozen clock
      core.pauseFocusSession(s2.id);
      core.conn.db
        .prepare("UPDATE focus_sessions SET paused_at = ? WHERE id = ?")
        .run(frozenPausedAt, s2.id);

      const preview2 = core.previewUndoBatch(batch2);
      expect(preview2.undoableCount).toBe(0);
      expect(preview2.skipped).toHaveLength(1);
      expect(() => core.undoBatch(batch2)).toThrow(B4WorkError);
      expect(readFocusRaw(s2.id)?.pausedMs).toBe(90_000);
    });

    it("prevents reopening running focus session with stale endedAt/actualMinutes on conflicted focus.completed, while keeping focus.updated partial metadata reverts working", () => {
      const item = core.createItem({ title: "Paired edit", priority: "none" });
      const session = core.startFocusSession({ label: "Ship release", plannedMinutes: 25 });
      advanceMs(25 * 60_000);

      const completeBatch = "focus-complete-batch";
      core.updateItem(item.id, { priority: "high" }, { batchId: completeBatch });
      core.completeFocusSession({ id: session.id, actualMinutes: 25 }, { batchId: completeBatch });

      // User edits actualMinutes (and endedAt) on the completed session
      const edited = core.updateFocusSession(session.id, { actualMinutes: 30, note: "Extra 5m" });
      expect(edited.actualMinutes).toBe(30);
      expect(edited.endedAt).toBeTruthy();

      const preview = core.previewUndoBatch(completeBatch);
      expect(preview.undoableCount).toBe(1);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.id).toBe(session.id);
      expect(preview.skipped[0]?.partiallyReverted).toBe(false);

      const undone = core.undoBatch(completeBatch);
      expect(undone.undoneCount).toBe(1);
      expect(core.getItem(item.id)?.priority).toBe("none");

      const stillCompleted = readFocusRaw(session.id);
      expect(stillCompleted?.status).toBe("completed");
      expect(stillCompleted?.actualMinutes).toBe(30);
      expect(stillCompleted?.endedAt).toBe(edited.endedAt);
      expect(stillCompleted?.note).toBe("Extra 5m");

      // Standalone focus.updated still supports clean partial metadata reverts
      const editBatch = "focus-updated-partial";
      core.updateFocusSession(
        session.id,
        { actualMinutes: 40, note: "Batch note" },
        { batchId: editBatch },
      );
      // User changes only note later -> actualMinutes & endedAt revert cleanly while newer note stays
      core.updateFocusSession(session.id, { note: "User final note" });

      const editPreview = core.previewUndoBatch(editBatch);
      expect(editPreview.undoableCount).toBe(1);
      expect(editPreview.skipped).toHaveLength(1);
      expect(editPreview.skipped[0]?.partiallyReverted).toBe(true);
      expect(editPreview.skipped[0]?.fields).toEqual(["note"]);

      const editUndone = core.undoBatch(editBatch);
      expect(editUndone.undoneCount).toBe(1);
      const afterPartial = readFocusRaw(session.id);
      expect(afterPartial?.actualMinutes).toBe(30);
      expect(afterPartial?.note).toBe("User final note");
    });

    it("enforces active-session guards in previewUndoBatch matching applyFocusSessionPatchReverse", () => {
      const item = core.createItem({ title: "With focus", priority: "none" });
      const s1 = core.startFocusSession({ label: "First timer", plannedMinutes: 25 });
      advanceMs(10 * 60_000);

      // 1) Cannot reopen completed session while another active focus session is running
      const finishBatch = "finish-s1";
      core.updateItem(item.id, { priority: "high" }, { batchId: finishBatch });
      core.completeFocusSession({ id: s1.id, actualMinutes: 10 }, { batchId: finishBatch });

      const s2 = core.startFocusSession({ label: "Second timer", plannedMinutes: 25 });
      expect(s2.status).toBe("running");

      const finishPreview = core.previewUndoBatch(finishBatch);
      expect(finishPreview.undoableCount).toBe(1);
      expect(finishPreview.skipped).toHaveLength(1);
      expect(finishPreview.skipped[0]?.id).toBe(s1.id);
      expect(finishPreview.skipped[0]?.reason).toContain("another focus timer is already active");

      const finishUndone = core.undoBatch(finishBatch);
      expect(finishUndone.undoneCount).toBe(1);
      expect(finishUndone.skipped).toHaveLength(1);
      expect(readFocusRaw(s1.id)?.status).toBe("completed");

      // 2) Cannot undo focus.extended after the session has ended
      const extendBatch = "extend-s2";
      core.extendFocusSession({ id: s2.id, addMinutes: 10 }, { batchId: extendBatch });
      core.completeFocusSession({ id: s2.id, actualMinutes: 5 });

      const extendPreview = core.previewUndoBatch(extendBatch);
      expect(extendPreview.undoableCount).toBe(0);
      expect(extendPreview.skipped).toHaveLength(1);
      expect(extendPreview.skipped[0]?.reason).toContain("already ended");
      expect(() => core.undoBatch(extendBatch)).toThrow("already ended");

      // 3) Cannot undo focus.canceled while another focus timer is active
      const s3 = core.startFocusSession({ label: "Third timer", plannedMinutes: 25 });
      const cancelBatch = "cancel-s3";
      core.cancelFocusSession(s3.id, { batchId: cancelBatch });
      core.startFocusSession({ label: "Fourth timer", plannedMinutes: 25 });

      const cancelPreview = core.previewUndoBatch(cancelBatch);
      expect(cancelPreview.undoableCount).toBe(0);
      expect(cancelPreview.skipped).toHaveLength(1);
      expect(cancelPreview.skipped[0]?.reason).toContain("another focus timer is already active");
      expect(() => core.undoBatch(cancelBatch)).toThrow("another focus timer is already active");
    });
  });

  describe("2. Cycle partial batch undo invariants and cycle.created undo item protection/detachment", () => {
    it("couples startDate <-> endDate when reverting one would invert the range, while allowing valid partial date reverts", () => {
      const sp = core.createSpace({ name: "Engineering", template: "project" });
      const cycle = core.createCycle({
        spaceId: sp.space.id,
        name: "Sprint 1",
        startDate: "2026-01-01",
        endDate: "2026-01-14",
      });

      // Shift both dates forward and rename in one batch
      const shiftBatch = "cycle-shift";
      core.updateCycle(
        cycle.id,
        { name: "Sprint 2", startDate: "2026-02-01", endDate: "2026-02-14" },
        { batchId: shiftBatch },
      );

      // User moves startDate forward to 2026-02-05 -> reverting endDate to 2026-01-14 would violate endDate >= startDate!
      core.updateCycle(cycle.id, { startDate: "2026-02-05" });

      const preview = core.previewUndoBatch(shiftBatch);
      expect(preview.undoableCount).toBe(1);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.partiallyReverted).toBe(true);
      expect(preview.skipped[0]?.fields?.sort()).toEqual(["endDate", "startDate"]);

      const undone = core.undoBatch(shiftBatch);
      expect(undone.undoneCount).toBe(1);
      const after = core.getCycle(cycle.id);
      expect(after?.name).toBe("Sprint 1");
      expect(after?.startDate).toBe("2026-02-05");
      expect(after?.endDate).toBe("2026-02-14");
      expect(after && after.endDate >= after.startDate).toBe(true);

      // When reverting startDate still preserves endDate >= startDate, it reverts cleanly!
      const c2 = core.createCycle({
        spaceId: sp.space.id,
        name: "Alpha",
        startDate: "2026-03-01",
        endDate: "2026-03-14",
      });
      const batch2 = "cycle-valid-partial";
      core.updateCycle(
        c2.id,
        { startDate: "2026-03-05", endDate: "2026-03-20" },
        { batchId: batch2 },
      );
      // User pushes endDate later to 2026-03-25 -> startDate can safely revert to 2026-03-01
      core.updateCycle(c2.id, { endDate: "2026-03-25" });

      const undone2 = core.undoBatch(batch2);
      expect(undone2.undoneCount).toBe(1);
      expect(core.getCycle(c2.id)?.startDate).toBe("2026-03-01");
      expect(core.getCycle(c2.id)?.endDate).toBe("2026-03-25");

      // Direct undoEvent also refuses inverted dates via assertDates in applyCyclePatchReverse
      const c3 = core.createCycle({
        spaceId: sp.space.id,
        name: "Direct guard",
        startDate: "2026-04-01",
        endDate: "2026-04-10",
      });
      core.updateCycle(c3.id, { endDate: "2026-04-20" });
      const extendEndEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "cycle.updated" && e.entityId === c3.id);
      expect(extendEndEv).toBeDefined();
      core.updateCycle(c3.id, { startDate: "2026-04-15" });
      if (extendEndEv) {
        expect(() => core.undoEvent(extendEndEv.id)).toThrow("A cycle can't end before it starts");
      }
      expect(core.getCycle(c3.id)?.startDate).toBe("2026-04-15");
      expect(core.getCycle(c3.id)?.endDate).toBe("2026-04-20");
    });

    it("couples status <-> finishedSummary on partial batch undo and validates in applyCyclePatchReverse", () => {
      const sp = core.createSpace({ name: "Delivery", template: "project" });
      const cycle = core.createCycle({
        spaceId: sp.space.id,
        name: "Sprint 3",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });
      core.createItem({ spaceId: sp.space.id, title: "Ship feature", cycleId: cycle.id });

      const finishBatch = "cycle-finish-batch";
      core.finishCycle(cycle.id, {}, { batchId: finishBatch });
      const firstSnap = core.getCycle(cycle.id)?.finishedSummary;
      expect(firstSnap).not.toBeNull();

      // Reopen and finish again later so status is still "completed" while finishedSummary differs
      advanceMs(5_000);
      core.updateCycle(cycle.id, { status: "active" });
      advanceMs(5_000);
      core.finishCycle(cycle.id, {});
      const secondSnap = core.getCycle(cycle.id)?.finishedSummary;
      expect(secondSnap).not.toEqual(firstSnap);

      // Preview & undoBatch MUST couple status with finishedSummary rather than setting status="active" with a stale snapshot!
      const preview = core.previewUndoBatch(finishBatch);
      expect(preview.undoableCount).toBe(0);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.fields?.sort()).toEqual(["finishedSummary", "status"]);
      expect(() => core.undoBatch(finishBatch)).toThrow(B4WorkError);

      const after = core.getCycle(cycle.id);
      expect(after?.status).toBe("completed");
      expect(after?.finishedSummary).toEqual(secondSnap);
    });

    it("protects cycle.created in undoBatch when active items remain, and cleanly detaches cycleId on forceDelete / direct undoEvent with full Redo fidelity", () => {
      const sp = core.createSpace({ name: "Product", template: "project" });
      const createBatch = "create-cycle-batch";
      const cycle = core.createCycle(
        {
          spaceId: sp.space.id,
          name: "Sprint 9",
          startDate: "2026-12-20",
          endDate: "2026-12-31",
        },
        { batchId: createBatch },
      );
      const item = core.createItem({
        spaceId: sp.space.id,
        title: "Work in Sprint 9",
        cycleId: cycle.id,
      });

      // Default preview & undoBatch protect the cycle while active items reference it
      const preview = core.previewUndoBatch(createBatch);
      expect(preview.undoableCount).toBe(0);
      expect(preview.keptCreated).toHaveLength(1);
      expect(preview.keptCreated[0]?.id).toBe(cycle.id);

      const keptRes = core.undoBatch(createBatch);
      expect(keptRes.undoneCount).toBe(0);
      expect(keptRes.keptCreated).toHaveLength(1);
      expect(core.getCycle(cycle.id)).not.toBeNull();
      expect(readItemCycleIdRaw(item.id)).toBe(cycle.id);

      // Force-deleting the cycle detaches active items via system/undo BEFORE soft-deleting so SQLite has no dangling cycle_id
      const forcedRes = core.undoBatch(createBatch, { forceDeleteIds: [cycle.id] });
      expect(forcedRes.undoneCount).toBe(1);
      expect(core.getCycle(cycle.id)).toBeNull();
      expect(readItemCycleIdRaw(item.id)).toBeNull();

      // redoBatch restores BOTH the cycle and the item's cycleId!
      core.redoBatch(createBatch);
      expect(core.getCycle(cycle.id)?.name).toBe("Sprint 9");
      expect(readItemCycleIdRaw(item.id)).toBe(cycle.id);

      // Direct undoEvent on cycle.created also detaches active items cleanly (and Undo -> Redo -> Undo preserves guard!)
      const createdEv = core
        .listEvents({ limit: 20 })
        .find((e) => e.action === "cycle.created" && e.entityId === cycle.id);
      expect(createdEv).toBeDefined();
      if (!createdEv) return;

      const undoEv = core.undoEvent(createdEv.id);
      expect(core.getCycle(cycle.id)).toBeNull();
      expect(readItemCycleIdRaw(item.id)).toBeNull();
      expect(undoEv.batchId).toBeTruthy();

      // undoChange on the undo event (via listBroughtAlong) restores BOTH cycle and item membership
      core.undoChange(undoEv.id);
      expect(core.getCycle(cycle.id)?.name).toBe("Sprint 9");
      expect(readItemCycleIdRaw(item.id)).toBe(cycle.id);

      // Undo #2 on the redo `event.undone` row still detaches active items cleanly
      const redoEv = core
        .listEvents({ limit: 10 })
        .find(
          (e) => e.action === "event.undone" && e.entityType === "cycle" && e.entityId === cycle.id,
        );
      expect(redoEv).toBeDefined();
      if (!redoEv) return;
      const undo2 = core.undoEvent(redoEv.id);
      expect(core.getCycle(cycle.id)).toBeNull();
      expect(readItemCycleIdRaw(item.id)).toBeNull();
      if (undo2.batchId) {
        core.redoUndoBatch(undo2.batchId);
        expect(core.getCycle(cycle.id)?.name).toBe("Sprint 9");
        expect(readItemCycleIdRaw(item.id)).toBe(cycle.id);
      }
    });
  });

  describe("3. page_template & smart_view batch undo parity and partial reverts", () => {
    it("handles page_template create/update/delete in previewUndoBatch and undoBatch, including revert_partial and modified-creation skip", () => {
      const item = core.createItem({ title: "Paired item", priority: "none" });

      // 1) page_template.created modified later -> preview matches undoBatch (skipped, no 409 crash)
      const createBatch = "tpl-create-batch";
      core.updateItem(item.id, { priority: "high" }, { batchId: createBatch });
      const tpl = core.createUserPageTemplate(
        { name: "Meeting Notes", description: "Initial", contentMd: "# Agenda" },
        { batchId: createBatch },
      );
      advanceMs(1000);
      core.updateUserPageTemplate(tpl.id, { description: "Edited later" });

      const createPreview = core.previewUndoBatch(createBatch);
      expect(createPreview.undoableCount).toBe(1);
      expect(createPreview.skipped).toHaveLength(1);
      expect(createPreview.skipped[0]?.id).toBe(tpl.id);
      expect(createPreview.skipped[0]?.fields).toEqual(["description"]);

      const createUndone = core.undoBatch(createBatch);
      expect(createUndone.undoneCount).toBe(1);
      expect(createUndone.skipped).toHaveLength(1);
      expect(core.getItem(item.id)?.priority).toBe("none");
      expect(core.getUserPageTemplate(tpl.id)?.description).toBe("Edited later");

      // 2) page_template.updated revert_partial merges onto current cleanly and round-trips through redoBatch
      advanceMs(1000);
      const updateBatch = "tpl-update-partial";
      core.updateUserPageTemplate(
        tpl.id,
        { name: "Batch Name", description: "Batch Desc", contentMd: "# Batch Body" },
        { batchId: updateBatch },
      );
      advanceMs(1000);
      core.updateUserPageTemplate(tpl.id, { name: "User Final Name" });

      const updatePreview = core.previewUndoBatch(updateBatch);
      expect(updatePreview.undoableCount).toBe(1);
      expect(updatePreview.skipped).toHaveLength(1);
      expect(updatePreview.skipped[0]?.partiallyReverted).toBe(true);
      expect(updatePreview.skipped[0]?.fields).toEqual(["name"]);

      const updateUndone = core.undoBatch(updateBatch);
      expect(updateUndone.undoneCount).toBe(1);
      const afterPartialUndo = core.getUserPageTemplate(tpl.id);
      expect(afterPartialUndo?.name).toBe("User Final Name");
      expect(afterPartialUndo?.description).toBe("Edited later");
      expect(afterPartialUndo?.contentMd).toBe("# Agenda");

      core.redoBatch(updateBatch);
      const afterPartialRedo = core.getUserPageTemplate(tpl.id);
      expect(afterPartialRedo?.name).toBe("User Final Name");
      expect(afterPartialRedo?.description).toBe("Batch Desc");
      expect(afterPartialRedo?.contentMd).toBe("# Batch Body");

      // 3) page_template.deleted restores cleanly via batch undo
      const deleteBatch = "tpl-delete-batch";
      core.deleteUserPageTemplate(tpl.id, { batchId: deleteBatch });
      expect(core.getUserPageTemplate(tpl.id)).toBeNull();
      expect(core.previewUndoBatch(deleteBatch).undoableCount).toBe(1);
      core.undoBatch(deleteBatch);
      expect(core.getUserPageTemplate(tpl.id)?.name).toBe("User Final Name");
    });

    it("skips modified smart_view.created in previewUndoBatch matching undoBatch, and reads raw views when a filtered Space is trashed", () => {
      const sp = core.createSpace({ name: "Filtered Space", template: "project" });
      const item = core.createItem({ spaceId: sp.space.id, title: "Task", priority: "none" });

      // 1) Modified smart_view.created -> preview matches undoBatch
      const batch1 = "sv-create-modified";
      core.updateItem(item.id, { priority: "high" }, { batchId: batch1 });
      const sv1 = core.createSmartView(
        { name: "Urgent Focus", color: "#111111", filter: { spaceIds: [sp.space.id] } },
        { batchId: batch1 },
      );
      advanceMs(1000);
      core.updateSmartView(sv1.id, { name: "Renamed Focus" });

      const preview1 = core.previewUndoBatch(batch1);
      expect(preview1.undoableCount).toBe(1);
      expect(preview1.skipped).toHaveLength(1);
      expect(preview1.skipped[0]?.id).toBe(sv1.id);
      expect(preview1.skipped[0]?.fields).toEqual(["name"]);

      const undone1 = core.undoBatch(batch1);
      expect(undone1.undoneCount).toBe(1);
      expect(undone1.skipped).toHaveLength(1);
      expect(core.getSmartView(sv1.id)?.name).toBe("Renamed Focus");

      // 2) Unmodified smart_view.created whose Space is later trashed still undoes cleanly via raw loader
      const sp2 = core.createSpace({ name: "Temporary Space", template: "project" });
      const batch2 = "sv-create-trashed-space";
      const sv2 = core.createSmartView(
        { name: "Temp View", color: "#222222", filter: { spaceIds: [sp2.space.id] } },
        { batchId: batch2 },
      );
      core.deleteSpace(sp2.space.id);

      const preview2 = core.previewUndoBatch(batch2);
      expect(preview2.undoableCount).toBe(1);
      expect(preview2.skipped).toEqual([]);
      const undone2 = core.undoBatch(batch2);
      expect(undone2.undoneCount).toBe(1);
      expect(core.getSmartView(sv2.id)).toBeNull();
    });
  });

  describe("4. Transitive spaceId coupling fixed-point loop and active cycleId validation", () => {
    it("propagates completedAt -> statusId -> spaceId -> { cycleId, labelIds, fields, parentId, type } transitively in partial batch undo", () => {
      const spaceA = core.createSpace({ name: "Origin", template: "project" });
      const spaceB = core.createSpace({ name: "Dest", template: "project" });
      const doneB = spaceB.statuses.find((s) => s.group === "done");
      const todoB = spaceB.statuses.find((s) => s.isDefault);
      expect(doneB && todoB).toBeTruthy();
      if (!doneB || !todoB) return;

      const labelA = core.createLabel({ spaceId: spaceA.space.id, name: "OnlyA" });
      const cycleA = core.createCycle({
        spaceId: spaceA.space.id,
        name: "Cycle A",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });
      core.createFieldDefinition({
        spaceId: spaceA.space.id,
        key: "tier",
        label: "Tier",
        type: "text",
      });
      const parentA = core.createItem({ spaceId: spaceA.space.id, title: "Parent A" });
      const child = core.createItem({
        spaceId: spaceA.space.id,
        parentId: parentA.id,
        title: "Moving subtask",
        priority: "none",
        labelIds: [labelA.id],
        cycleId: cycleA.id,
        fields: { tier: "gold" },
      });

      // Single batch event moves child out of Space A into Space B, marks Done, and raises priority
      const moveBatch = "transitive-move-complete";
      core.updateItem(
        child.id,
        {
          spaceId: spaceB.space.id,
          statusId: doneB.id,
          priority: "high",
        },
        { batchId: moveBatch },
      );

      // Later user reopens and re-completes in Space B so statusId is STILL doneB, spaceId is STILL spaceB,
      // and ONLY completedAt has a newer timestamp!
      advanceMs(60_000);
      core.updateItem(child.id, { statusId: todoB.id });
      advanceMs(60_000);
      core.updateItem(child.id, { statusId: doneB.id });
      const newerCompletedAt = core.getItem(child.id)?.completedAt;
      expect(newerCompletedAt).toBeTruthy();

      const preview = core.previewUndoBatch(moveBatch);
      expect(preview.undoableCount).toBe(1);
      expect(preview.skipped).toHaveLength(1);
      expect(preview.skipped[0]?.partiallyReverted).toBe(true);
      expect(preview.skipped[0]?.fields).toEqual(
        expect.arrayContaining([
          "completedAt",
          "statusId",
          "spaceId",
          "cycleId",
          "labelIds",
          "fields",
          "parentId",
        ]),
      );

      const undone = core.undoBatch(moveBatch);
      expect(undone.undoneCount).toBe(1);

      // Only unrelated priority reverted; item stays coherent in Space B with zero cross-Space corruption!
      const after = core.getItem(child.id);
      expect(after?.priority).toBe("none");
      expect(after?.spaceId).toBe(spaceB.space.id);
      expect(after?.statusId).toBe(doneB.id);
      expect(after?.completedAt).toBe(newerCompletedAt);
      expect(after?.cycleId).toBeNull();
      expect(after?.labelIds).toEqual([]);
      expect(after?.parentId).toBeNull();
      expect(after?.fields).not.toHaveProperty("tier");
    });

    it("never reverts item.type back to intake when spaceId, scheduledFor, or waitingOn keeps the item decided", () => {
      const spaceA = core.createSpace({ name: "Space A", template: "project" });
      const spaceB = core.createSpace({ name: "Space B", template: "project" });

      // Case 1: Intake scheduled in batch, then rescheduled later -> priority reverts, type stays "task"
      const intake1 = core.createItem({ title: "Capture 1", type: "intake", priority: "none" });
      const batch1 = "intake-schedule-batch";
      core.updateItem(
        intake1.id,
        { scheduledFor: "2026-12-28", priority: "high" },
        { batchId: batch1 },
      );
      expect(core.getItem(intake1.id)?.type).toBe("task");
      core.updateItem(intake1.id, { scheduledFor: "2026-12-29" });

      core.undoBatch(batch1);
      expect(core.getItem(intake1.id)?.priority).toBe("none");
      expect(core.getItem(intake1.id)?.scheduledFor).toBe("2026-12-29");
      expect(core.getItem(intake1.id)?.type).toBe("task");

      // Case 2: Intake moved to Space A in batch, then moved to Space B later -> priority reverts, type stays "task"
      const intake2 = core.createItem({ title: "Capture 2", type: "intake", priority: "none" });
      const batch2 = "intake-space-batch";
      core.updateItem(
        intake2.id,
        { spaceId: spaceA.space.id, priority: "high" },
        { batchId: batch2 },
      );
      core.updateItem(intake2.id, { spaceId: spaceB.space.id });

      core.undoBatch(batch2);
      expect(core.getItem(intake2.id)?.priority).toBe("none");
      expect(core.getItem(intake2.id)?.spaceId).toBe(spaceB.space.id);
      expect(core.getItem(intake2.id)?.type).toBe("task");

      // Case 3: Intake scheduled in batch, then moved into Space A without touching scheduledFor -> scheduledFor reverts, type stays "task"
      const intake3 = core.createItem({ title: "Capture 3", type: "intake" });
      const batch3 = "intake-sched-then-space";
      core.updateItem(intake3.id, { scheduledFor: "2026-12-28" }, { batchId: batch3 });
      core.updateItem(intake3.id, { spaceId: spaceA.space.id });

      core.undoBatch(batch3);
      expect(core.getItem(intake3.id)?.scheduledFor).toBeNull();
      expect(core.getItem(intake3.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(intake3.id)?.type).toBe("task");
    });

    it("rejects active item cycleId undo with 409 CONFLICT for deleted, missing, cross-Space, and module-disabled Cycles", () => {
      const spaceA = core.createSpace({ name: "Cycles A", template: "project" });
      const spaceB = core.createSpace({ name: "Cycles B", template: "project" });
      const cycleA = core.createCycle({
        spaceId: spaceA.space.id,
        name: "Sprint A",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });
      const item = core.createItem({
        spaceId: spaceA.space.id,
        title: "Cycle member",
        priority: "none",
        cycleId: cycleA.id,
      });

      const clearBatch = "clear-cycle-batch";
      core.updateItem(item.id, { cycleId: null, priority: "high" }, { batchId: clearBatch });
      const clearEv = core
        .listEvents({ limit: 5 })
        .find((e) => e.batchId === clearBatch && e.entityId === item.id);
      expect(clearEv).toBeDefined();
      if (!clearEv) return;

      // 1) Deleted cycle -> direct undoEvent throws 409 CONFLICT, while undoBatch reverts priority and skips cycleId!
      core.deleteCycle(cycleA.id);
      expect(() => core.undoEvent(clearEv.id)).toThrow(B4WorkError);
      expect(() => core.undoEvent(clearEv.id)).toThrow("that cycle is in the Trash");
      expect(readItemCycleIdRaw(item.id)).toBeNull();

      const previewDeleted = core.previewUndoBatch(clearBatch);
      expect(previewDeleted.undoableCount).toBe(1);
      expect(previewDeleted.skipped).toHaveLength(1);
      expect(previewDeleted.skipped[0]?.fields).toEqual(["cycleId"]);
      expect(previewDeleted.skipped[0]?.reason).toContain("that cycle is in the Trash");

      // Restore cycle, then disable Cycles module for Space A
      core.restoreFromTrash({ entityType: "cycle", id: cycleA.id });
      core.setModuleConfig("cycles", { spaceId: spaceA.space.id, enabled: false });
      expect(() => core.undoEvent(clearEv.id)).toThrow("Cycles is turned off");
      expect(core.previewUndoBatch(clearBatch).skipped[0]?.reason).toContain(
        "Cycles is turned off",
      );

      // Re-enable Cycles, then move item to Space B -> cross-Space cycle rejected!
      core.setModuleConfig("cycles", { spaceId: spaceA.space.id, enabled: true });
      core.updateItem(item.id, { spaceId: spaceB.space.id });
      expect(() => core.undoEvent(clearEv.id)).toThrow("belongs to another Space");
      expect(core.previewUndoBatch(clearBatch).skipped[0]?.reason).toContain(
        "belongs to another Space",
      );

      // Move back to Space A and hard-delete cycle row -> missing cycle rejected!
      core.updateItem(item.id, { spaceId: spaceA.space.id });
      core.conn.db.prepare("DELETE FROM cycles WHERE id = ?").run(cycleA.id);
      expect(() => core.undoEvent(clearEv.id)).toThrow("no longer exists");

      // Batch undo reverts priority while leaving cycleId null cleanly
      const partialRes = core.undoBatch(clearBatch);
      expect(partialRes.undoneCount).toBe(1);
      expect(core.getItem(item.id)?.priority).toBe("none");
      expect(readItemCycleIdRaw(item.id)).toBeNull();
    });
  });

  describe("5. Multi-hop parent+subtask Space moves within one batch (A -> B -> C and A -> B -> A)", () => {
    it("undoes and redoes single-batch Space A -> Space B -> Space C with zero 409s and full label/cycle/status fidelity", () => {
      const spaceA = core.createSpace({ name: "Alpha", template: "project" });
      const spaceB = core.createSpace({ name: "Beta", template: "project" });
      const spaceC = core.createSpace({ name: "Gamma", template: "project" });
      const inProgressA = spaceA.statuses.find((s) => s.group === "in_progress");
      expect(inProgressA).toBeDefined();
      if (!inProgressA) return;

      const labelA = core.createLabel({ spaceId: spaceA.space.id, name: "AlphaOnly" });
      const cycleA = core.createCycle({
        spaceId: spaceA.space.id,
        name: "Alpha Cycle",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });
      const parent = core.createItem({
        spaceId: spaceA.space.id,
        title: "Parent task",
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });
      const child = core.createItem({
        spaceId: spaceA.space.id,
        parentId: parent.id,
        title: "Subtask",
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });

      // Double move in ONE batch: A -> B -> C
      const batchId = "double-move-abc";
      core.updateItem(parent.id, { spaceId: spaceB.space.id }, { batchId });
      core.updateItem(parent.id, { spaceId: spaceC.space.id }, { batchId });

      expect(core.getItem(parent.id)?.spaceId).toBe(spaceC.space.id);
      expect(core.getItem(child.id)?.spaceId).toBe(spaceC.space.id);

      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(4);
      expect(preview.undoableCount).toBe(4);
      expect(preview.skipped).toEqual([]);

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(4);
      expect(undone.skipped).toEqual([]);
      expect(undone.undoBatchId).toBeTruthy();

      expect(core.getItem(parent.id)).toMatchObject({
        spaceId: spaceA.space.id,
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });
      expect(core.getItem(child.id)).toMatchObject({
        spaceId: spaceA.space.id,
        parentId: parent.id,
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });

      // Redo via redoBatch moves both cleanly back to Space C
      const redone = core.redoBatch(batchId);
      expect(redone).toHaveLength(4);
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceC.space.id);
      expect(core.getItem(child.id)?.spaceId).toBe(spaceC.space.id);

      // Undo #2 and redo via redoUndoBatch also succeeds cleanly
      const undone2 = core.undoBatch(batchId);
      expect(undone2.undoneCount).toBe(4);
      expect(undone2.skipped).toEqual([]);
      expect(core.getItem(child.id)).toMatchObject({
        spaceId: spaceA.space.id,
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });
      if (undone2.undoBatchId) {
        core.redoUndoBatch(undone2.undoBatchId);
        expect(core.getItem(parent.id)?.spaceId).toBe(spaceC.space.id);
        expect(core.getItem(child.id)?.spaceId).toBe(spaceC.space.id);
      }
    });

    it("undoes and redoes single-batch Space A -> Space B -> Space A restoring dropped Space A labels/cycle/status", () => {
      const spaceA = core.createSpace({ name: "HomeA", template: "project" });
      const spaceB = core.createSpace({ name: "DetourB", template: "project" });
      const inProgressA = spaceA.statuses.find((s) => s.group === "in_progress");
      expect(inProgressA).toBeDefined();
      if (!inProgressA) return;

      const labelA = core.createLabel({ spaceId: spaceA.space.id, name: "HomeTag" });
      const cycleA = core.createCycle({
        spaceId: spaceA.space.id,
        name: "Home Cycle",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });
      const parent = core.createItem({
        spaceId: spaceA.space.id,
        title: "Roundtrip parent",
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });
      const child = core.createItem({
        spaceId: spaceA.space.id,
        parentId: parent.id,
        title: "Roundtrip child",
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });

      const batchId = "double-move-aba";
      core.updateItem(parent.id, { spaceId: spaceB.space.id }, { batchId });
      core.updateItem(parent.id, { spaceId: spaceA.space.id }, { batchId });

      // After forward A -> B -> A, labels and cycle were dropped during the detour
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(child.id)?.labelIds).toEqual([]);
      expect(core.getItem(child.id)?.cycleId).toBeNull();

      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(4);
      expect(preview.undoableCount).toBe(4);
      expect(preview.skipped).toEqual([]);

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(4);
      expect(undone.skipped).toEqual([]);
      expect(core.getItem(parent.id)).toMatchObject({
        spaceId: spaceA.space.id,
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });
      expect(core.getItem(child.id)).toMatchObject({
        spaceId: spaceA.space.id,
        parentId: parent.id,
        statusId: inProgressA.id,
        labelIds: [labelA.id],
        cycleId: cycleA.id,
      });

      // Redo via redoBatch and redoUndoBatch both succeed cleanly with zero spurious 409s
      core.redoBatch(batchId);
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(child.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(child.id)?.labelIds).toEqual([]);
      expect(core.getItem(child.id)?.cycleId).toBeNull();

      const undone2 = core.undoBatch(batchId);
      expect(undone2.undoneCount).toBe(4);
      expect(core.getItem(child.id)?.labelIds).toEqual([labelA.id]);
      expect(core.getItem(child.id)?.cycleId).toBe(cycleA.id);
      if (undone2.undoBatchId) {
        core.redoUndoBatch(undone2.undoBatchId);
        expect(core.getItem(child.id)?.spaceId).toBe(spaceA.space.id);
        expect(core.getItem(child.id)?.labelIds).toEqual([]);
      }
    });
  });

  describe("6. redoBatch and listBroughtAlong preserve followSubtasks labels, cycles, statuses, and linked pages", () => {
    it("preserves Space-scoped labels, Cycles, non-default statuses, and linked pages on subtasks across move -> undoBatch -> redoBatch", () => {
      // Source has no in_progress status (blank template), so moving a subtask back to Source downgrades
      // its non-default status to Todo; redoBatch must restore the original Target status via system/undo.
      const spaceA = core.createSpace({ name: "Source", template: "blank" });
      const spaceB = core.createSpace({ name: "Target", template: "project" });
      const inProgressB = spaceB.statuses.find((s) => s.group === "in_progress");
      expect(inProgressB).toBeDefined();
      if (!inProgressB) return;
      const labelB = core.createLabel({ spaceId: spaceB.space.id, name: "TargetTag" });
      const cycleB = core.createCycle({
        spaceId: spaceB.space.id,
        name: "Target Cycle",
        startDate: "2026-12-20",
        endDate: "2026-12-31",
      });

      const parent = core.createItem({ spaceId: spaceA.space.id, title: "Parent" });
      const moveBatch = "move-parent-to-target";
      core.updateItem(parent.id, { spaceId: spaceB.space.id }, { batchId: moveBatch });

      // Subtask added AFTER moveBatch in Target Space with Space-scoped label, Cycle, non-default status, and linked page
      const sub = core.createItem({
        spaceId: spaceB.space.id,
        parentId: parent.id,
        title: "Post-move subtask",
        statusId: inProgressB.id,
        labelIds: [labelB.id],
        cycleId: cycleB.id,
      });
      expect(sub.statusId).toBe(inProgressB.id);
      const linkedPage = core.createPage({
        spaceId: spaceB.space.id,
        title: "Subtask spec",
        contentMd: "Spec details",
        linkedItemId: sub.id,
      });

      // Undo batch moves parent back to Source, and followSubtasks moves subtask & linked page via system/undo
      const undone = core.undoBatch(moveBatch);
      expect(undone.undoneCount).toBe(1);
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(sub.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getItem(sub.id)?.labelIds).toEqual([]);
      expect(core.getItem(sub.id)?.cycleId).toBeNull();
      expect(core.getPage(linkedPage.id)?.spaceId).toBe(spaceA.space.id);

      // Redo batch reverses the system/undo follow-up rows too, restoring label, cycle, non-default status, and linked page!
      core.redoBatch(moveBatch);
      expect(core.getItem(parent.id)?.spaceId).toBe(spaceB.space.id);
      expect(core.getItem(sub.id)).toMatchObject({
        spaceId: spaceB.space.id,
        statusId: inProgressB.id,
        labelIds: [labelB.id],
        cycleId: cycleB.id,
      });
      expect(core.getPage(linkedPage.id)?.spaceId).toBe(spaceB.space.id);

      // Repeat Undo -> Redo a second time to verify stability across repeated cycles
      core.undoBatch(moveBatch);
      expect(core.getItem(sub.id)?.spaceId).toBe(spaceA.space.id);
      expect(core.getPage(linkedPage.id)?.spaceId).toBe(spaceA.space.id);
      core.redoBatch(moveBatch);
      expect(core.getItem(sub.id)).toMatchObject({
        spaceId: spaceB.space.id,
        statusId: inProgressB.id,
        labelIds: [labelB.id],
        cycleId: cycleB.id,
      });
      expect(core.getPage(linkedPage.id)?.spaceId).toBe(spaceB.space.id);
    });

    it("unfreezes auto-completed cycles frozen by followSubtasks during both redoBatch and History undoChange", () => {
      const spaceA = core.createSpace({ name: "Origin2", template: "project" });
      const spaceB = core.createSpace({ name: "Dest2", template: "project" });
      const doneB = spaceB.statuses.find((s) => s.group === "done");
      expect(doneB).toBeDefined();
      if (!doneB) return;

      // Cycle that already ended before today (2026-12-26)
      const pastCycle = core.createCycle({
        spaceId: spaceB.space.id,
        name: "Ended Cycle",
        startDate: "2026-12-01",
        endDate: "2026-12-15",
      });

      const parent = core.createItem({ spaceId: spaceA.space.id, title: "Parent2" });
      const moveBatch = "move-parent-freeze-cycle";
      core.updateItem(parent.id, { spaceId: spaceB.space.id }, { batchId: moveBatch });

      // Completed subtask in pastCycle makes pastCycle auto-completed (no snapshot written yet)
      const sub = core.createItem({
        spaceId: spaceB.space.id,
        parentId: parent.id,
        title: "Done subtask",
        statusId: doneB.id,
        cycleId: pastCycle.id,
      });
      expect(readCycleRaw(pastCycle.id)?.finishedSummary).toBeNull();

      // 1) Undo batch -> followSubtasks freezes pastCycle under system/undo -> redoBatch unfreezes it!
      core.undoBatch(moveBatch);
      expect(readCycleRaw(pastCycle.id)?.status).toBe("completed");
      expect(readCycleRaw(pastCycle.id)?.finishedSummary).not.toBeNull();
      expect(core.getItem(sub.id)?.spaceId).toBe(spaceA.space.id);

      core.redoBatch(moveBatch);
      expect(core.getItem(sub.id)).toMatchObject({
        spaceId: spaceB.space.id,
        cycleId: pastCycle.id,
        statusId: doneB.id,
      });
      expect(readCycleRaw(pastCycle.id)?.finishedSummary).toBeNull();

      // 2) History undoChange on the undo event (via listBroughtAlong) also unfreezes pastCycle!
      const undone2 = core.undoBatch(moveBatch);
      const undoParentEv = undone2.events.find((e) => e.entityId === parent.id);
      expect(undoParentEv).toBeDefined();
      expect(readCycleRaw(pastCycle.id)?.finishedSummary).not.toBeNull();
      if (!undoParentEv) return;

      core.undoChange(undoParentEv.id);
      expect(core.getItem(sub.id)).toMatchObject({
        spaceId: spaceB.space.id,
        cycleId: pastCycle.id,
        statusId: doneB.id,
      });
      expect(readCycleRaw(pastCycle.id)?.finishedSummary).toBeNull();
    });
  });
});
