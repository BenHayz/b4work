import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  createSqliteBackup,
  deleteSqliteBackup,
  getBackupsDir,
  listBackups,
  prunePreRestoreBackups,
  verifySqliteBackup,
} from "../backup.ts";
import { B4WorkError } from "../errors.ts";

describe("P1 daily-driver fixes (#95, #104, #75, #91)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // #95: Moving an item to another Space moves subtasks & handles canceled items
  // -------------------------------------------------------------------------

  describe("#95 Space moves, subtasks, and canceled items", () => {
    it("moves nested subtasks with their parent in one undoable batch, remapping statuses and stripping old-Space labels", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
        const garden = core.createSpace({ name: "Garden", template: "blank" });
        const kitchenInProgress = kitchen.statuses.find((s) => s.group === "in_progress");
        const kitchenDone = kitchen.statuses.find((s) => s.group === "done");
        const gardenDoing = garden.statuses.find((s) => s.group === "in_progress");
        const gardenDone = garden.statuses.find((s) => s.group === "done");
        expect(kitchenInProgress && kitchenDone && gardenDoing && gardenDone).toBeTruthy();

        const kitchenLabel = core.createLabel({
          spaceId: kitchen.space.id,
          name: "oven",
          color: "#f97316",
        });
        const globalLabel = core.createLabel({
          spaceId: null,
          name: "urgent",
          color: "#ef4444",
        });
        const cycle = core.createCycle({
          spaceId: kitchen.space.id,
          name: "January",
          startDate: "2026-12-20",
          endDate: "2026-12-27",
        });

        const parent = core.createItem({
          spaceId: kitchen.space.id,
          title: "Plan the party",
          cycleId: cycle.id,
          labelIds: [kitchenLabel.id, globalLabel.id],
        });
        const sub1 = core.createItem({
          spaceId: kitchen.space.id,
          parentId: parent.id,
          title: "Buy candles",
          statusId: kitchenInProgress?.id,
          labelIds: [kitchenLabel.id, globalLabel.id],
          cycleId: cycle.id,
        });
        const sub2 = core.createItem({
          spaceId: kitchen.space.id,
          parentId: parent.id,
          title: "Bake the cake",
          statusId: kitchenDone?.id,
        });
        const grand = core.createItem({
          spaceId: kitchen.space.id,
          parentId: sub1.id,
          title: "Pick candle colors",
          labelIds: [kitchenLabel.id],
        });

        const effects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(parent.id, { spaceId: garden.space.id }, { itemEffects: effects });

        expect(effects.affectedSubtasks).toBe(3);
        expect(core.getItem(parent.id)?.spaceId).toBe(garden.space.id);
        expect(core.getItem(parent.id)?.cycleId).toBeNull();
        expect(core.getItem(parent.id)?.labelIds).toEqual([globalLabel.id]);

        const movedSub1 = core.getItem(sub1.id);
        expect(movedSub1?.spaceId).toBe(garden.space.id);
        expect(movedSub1?.statusId).toBe(gardenDoing?.id);
        expect(movedSub1?.labelIds).toEqual([globalLabel.id]);
        expect(movedSub1?.cycleId).toBeNull();

        const movedSub2 = core.getItem(sub2.id);
        expect(movedSub2?.spaceId).toBe(garden.space.id);
        expect(movedSub2?.statusId).toBe(gardenDone?.id);
        expect(movedSub2?.completedAt).not.toBeNull();

        const movedGrand = core.getItem(grand.id);
        expect(movedGrand?.spaceId).toBe(garden.space.id);
        expect(movedGrand?.labelIds).toEqual([]);

        // Deleting Kitchen now leaves Garden's moved subtasks completely intact!
        core.deleteSpace(kitchen.space.id);
        expect(
          core
            .listSubtasks(parent.id)
            .map((s) => s.id)
            .sort(),
        ).toEqual([sub1.id, sub2.id].sort());
        expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ total: 2, completed: 1 });

        // Restore Kitchen and test 1-click Undo reverts parent + all 3 subtasks!
        core.restoreFromTrash({ entityType: "space", id: kitchen.space.id });
        const moveEv = core
          .listEvents({ limit: 20 })
          .find((e) => e.action === "item.updated" && e.entityId === parent.id);
        expect(moveEv?.batchId).toBeTruthy();
        core.undoBatch(moveEv?.batchId ?? "");

        expect(core.getItem(parent.id)?.spaceId).toBe(kitchen.space.id);
        expect(core.getItem(sub1.id)?.spaceId).toBe(kitchen.space.id);
        expect(core.getItem(sub1.id)?.statusId).toBe(kitchenInProgress?.id);
        expect(core.getItem(sub1.id)?.labelIds.sort()).toEqual(
          [kitchenLabel.id, globalLabel.id].sort(),
        );
        expect(core.getItem(sub2.id)?.spaceId).toBe(kitchen.space.id);
        expect(core.getItem(grand.id)?.spaceId).toBe(kitchen.space.id);

        // Attempting to remove an item from all Spaces is rejected in strict Space root mode
        expect(() => core.updateItem(parent.id, { spaceId: null as unknown as string })).toThrow(
          /Every item must belong to a Space/i,
        );
        expect(core.getItem(parent.id)?.spaceId).toBe(kitchen.space.id);
        expect(core.getItem(sub1.id)?.spaceId).toBe(kitchen.space.id);
        expect(core.getItem(grand.id)?.spaceId).toBe(kitchen.space.id);
      } finally {
        core.close();
      }
    });

    it("handles bulkUpdateItems Space moves including parent+child selections in reverse order", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const src = core.createSpace({ name: "Src", template: "project" });
        const dst = core.createSpace({ name: "Dst", template: "project" });
        const p1 = core.createItem({ spaceId: src.space.id, title: "P1" });
        const c1 = core.createItem({ spaceId: src.space.id, parentId: p1.id, title: "C1" });
        const p2 = core.createItem({ spaceId: src.space.id, title: "P2" });
        const c2 = core.createItem({ spaceId: src.space.id, parentId: p2.id, title: "C2" });

        // Pass child BEFORE parent for p1, and only parent for p2
        const res = core.bulkUpdateItems({
          ids: [c1.id, p1.id, p2.id],
          patch: { spaceId: dst.space.id },
        });
        expect(res.updatedCount).toBe(3);
        expect(res.affectedSubtasks).toBe(1); // c2 was cascaded outside explicit selection
        expect(core.getItem(c1.id)?.parentId).toBe(p1.id);
        expect(core.getItem(c1.id)?.spaceId).toBe(dst.space.id);
        expect(core.getItem(c2.id)?.parentId).toBe(p2.id);
        expect(core.getItem(c2.id)?.spaceId).toBe(dst.space.id);

        // One undoBatch reverts all 4 items
        core.undoBatch(res.batchId);
        expect(core.getItem(p1.id)?.spaceId).toBe(src.space.id);
        expect(core.getItem(c1.id)?.spaceId).toBe(src.space.id);
        expect(core.getItem(p2.id)?.spaceId).toBe(src.space.id);
        expect(core.getItem(c2.id)?.spaceId).toBe(src.space.id);
      } finally {
        core.close();
      }
    });

    it("getSubtaskCounts excludes subtasks in soft-deleted Spaces", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const spA = core.createSpace({ name: "Space A", template: "project" });
        const spB = core.createSpace({ name: "Space B", template: "project" });
        const parent = core.createItem({ spaceId: spA.space.id, title: "Parent" });
        const liveSub = core.createItem({
          spaceId: spA.space.id,
          parentId: parent.id,
          title: "Live Sub",
        });
        // Simulate a legacy pre-1.7.1 cross-Space subtask row directly in SQLite
        const strandedSub = core.createItem({
          spaceId: spB.space.id,
          title: "Stranded Sub",
        });
        core.conn.db
          .prepare("UPDATE items SET parent_id = ? WHERE id = ?")
          .run(parent.id, strandedSub.id);
        core.deleteSpace(spB.space.id);

        expect(core.listSubtasks(parent.id).map((s) => s.id)).toEqual([liveSub.id]);
        expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ total: 1, completed: 0 });
        expect(core.getItem(strandedSub.id)).toBeNull();
      } finally {
        core.close();
      }
    });

    it("clears parentId when moving a subtask whose parent is in Trash to another Space so restoring the parent never creates a cross-Space subtask", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const spA = core.createSpace({ name: "Space A", template: "project" });
        const spB = core.createSpace({ name: "Space B", template: "project" });
        const parent = core.createItem({ spaceId: spA.space.id, title: "Trashed parent" });
        const sub = core.createItem({
          spaceId: spA.space.id,
          parentId: parent.id,
          title: "Child subtask",
        });

        // Put parent in Trash while child remains active
        core.conn.db
          .prepare("UPDATE items SET deleted_at = ? WHERE id = ?")
          .run(core.nowIso(), parent.id);

        const effects = {
          affectedSubtasks: 0,
          detachedFromParentTitle: null as string | null,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        const moved = core.updateItem(sub.id, { spaceId: spB.space.id }, { itemEffects: effects });
        expect(moved.spaceId).toBe(spB.space.id);
        expect(moved.parentId).toBeNull();
        // Trashed parent should not be reported as an active detached parent title
        expect(effects.detachedFromParentTitle).toBeNull();

        // Restoring the parent later must not leave a cross-Space parent/subtask pair
        core.restoreFromTrash({ entityType: "item", id: parent.id });
        expect(core.getItem(parent.id)?.spaceId).toBe(spA.space.id);
        expect(core.listSubtasks(parent.id)).toEqual([]);
        expect(core.getItem(sub.id)?.parentId).toBeNull();
        expect(core.getItem(sub.id)?.spaceId).toBe(spB.space.id);

        // Contrast: moving a subtask whose parent IS active clears parentId AND sets detachedFromParentTitle
        const activeParent = core.createItem({ spaceId: spA.space.id, title: "Active parent" });
        const activeSub = core.createItem({
          spaceId: spA.space.id,
          parentId: activeParent.id,
          title: "Active child",
        });
        const activeEffects = {
          affectedSubtasks: 0,
          detachedFromParentTitle: null as string | null,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        const detached = core.updateItem(
          activeSub.id,
          { spaceId: spB.space.id },
          { itemEffects: activeEffects },
        );
        expect(detached.parentId).toBeNull();
        expect(activeEffects.detachedFromParentTitle).toBe("Active parent");
      } finally {
        core.close();
      }
    });

    it("migration core:13 repairs legacy subtasks stranded in a different Space from their parent", () => {
      const dir = makeTempDir("b4work-mig13-");
      const dbPath = join(dir, "state.sqlite");

      const core1 = new B4WorkCore(dbPath);
      const kitchen = core1.createSpace({ name: "Kitchen", template: "project" });
      const garden = core1.createSpace({ name: "Garden", template: "blank" });
      const kitchenDoing = kitchen.statuses.find((s) => s.group === "in_progress");
      const kitchenCanceled = kitchen.statuses.find((s) => s.group === "canceled");
      const kitchenLabel = core1.createLabel({
        spaceId: kitchen.space.id,
        name: "oven",
        color: "#f97316",
      });
      const parent = core1.createItem({ spaceId: garden.space.id, title: "Parent in Garden" });
      // Simulate legacy pre-1.7.1 stranded subtasks in Kitchen pointing to a parent in Garden
      const subOpen = core1.createItem({
        spaceId: kitchen.space.id,
        title: "Stranded open sub",
        statusId: kitchenDoing?.id,
        labelIds: [kitchenLabel.id],
      });
      const subCanceled = core1.createItem({
        spaceId: kitchen.space.id,
        title: "Stranded canceled sub",
        statusId: kitchenCanceled?.id,
      });
      core1.conn.db
        .prepare("UPDATE items SET parent_id = ? WHERE id IN (?, ?)")
        .run(parent.id, subOpen.id, subCanceled.id);
      core1.close();

      // Simulate upgrading from schema core:12 -> core:13
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 13");
      rawDb.close();

      const core2 = new B4WorkCore(dbPath, { allowMigrate: true });
      try {
        const gardenDoing = garden.statuses.find((s) => s.group === "in_progress");
        const repairedOpen = core2.getItem(subOpen.id);
        expect(repairedOpen?.spaceId).toBe(garden.space.id);
        expect(repairedOpen?.statusId).toBe(gardenDoing?.id);
        expect(repairedOpen?.labelIds).toEqual([]);
        expect(repairedOpen?.archivedAt).toBeNull();

        const repairedCanceled = core2.getItem(subCanceled.id);
        expect(repairedCanceled?.spaceId).toBe(garden.space.id);
        expect(repairedCanceled?.archivedAt).not.toBeNull();
      } finally {
        core2.close();
      }
    });

    it("migration core:13 maps completed No-Space subtasks to done, promotes intake to task, and safely skips parent cycles", () => {
      const dir = makeTempDir("b4work-mig13-edge-");
      const dbPath = join(dir, "state.sqlite");

      const core1 = new B4WorkCore(dbPath);
      const garden = core1.createSpace({ name: "Garden", template: "blank" });
      const kitchen = core1.createSpace({ name: "Kitchen", template: "project" });
      const gardenDone = garden.statuses.find((s) => s.group === "done");
      expect(gardenDone).toBeTruthy();

      const parent = core1.createItem({ spaceId: garden.space.id, title: "Parent in Garden" });
      const doneNoSpaceSub = core1.createItem({
        spaceId: null,
        title: "Completed personal subtask",
      });
      core1.updateItem(doneNoSpaceSub.id, { completedAt: core1.nowIso() });
      const intakeSub = core1.createItem({ spaceId: null, title: "Intake subtask" });
      expect(intakeSub.type).toBe("task");
      expect(intakeSub.listId).toBe(core1.getInboxSettings().inboxListId);

      // Attach both as stranded No-Space children of parent, plus create a corrupted 2-node parent cycle across Spaces
      const cycA = core1.createItem({ spaceId: garden.space.id, title: "Cycle A" });
      const cycB = core1.createItem({ spaceId: kitchen.space.id, title: "Cycle B" });
      core1.conn.db
        .prepare("UPDATE items SET parent_id = ? WHERE id IN (?, ?)")
        .run(parent.id, doneNoSpaceSub.id, intakeSub.id);
      core1.conn.db.prepare("UPDATE items SET parent_id = ? WHERE id = ?").run(cycB.id, cycA.id);
      core1.conn.db.prepare("UPDATE items SET parent_id = ? WHERE id = ?").run(cycA.id, cycB.id);
      core1.close();

      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 13");
      rawDb.close();

      const core2 = new B4WorkCore(dbPath, { allowMigrate: true });
      try {
        const repairedDone = core2.getItem(doneNoSpaceSub.id);
        expect(repairedDone?.spaceId).toBe(garden.space.id);
        expect(repairedDone?.statusId).toBe(gardenDone?.id);
        expect(repairedDone?.completedAt).not.toBeNull();

        const repairedIntake = core2.getItem(intakeSub.id);
        expect(repairedIntake?.spaceId).toBe(garden.space.id);
        expect(repairedIntake?.type).toBe("task");

        // Corrupted parent cycle is untouched (no-op)
        expect(core2.getItem(cycA.id)?.spaceId).toBe(garden.space.id);
        expect(core2.getItem(cycB.id)?.spaceId).toBe(kitchen.space.id);
      } finally {
        core2.close();
      }
    });

    it("clears canceledStatusFallback on explicit status/completion edits while archived and maps completed No-Space items to done on Space move", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
        const garden = core.createSpace({ name: "Garden", template: "blank" });
        const kitchenCanceled = kitchen.statuses.find((s) => s.group === "canceled");
        const kitchenDone = kitchen.statuses.find((s) => s.group === "done");
        const kitchenInProgress = kitchen.statuses.find((s) => s.group === "in_progress");
        const gardenDoing = garden.statuses.find((s) => s.group === "in_progress");
        const gardenDone = garden.statuses.find((s) => s.group === "done");
        const gardenTodo = garden.statuses.find((s) => s.group === "todo");
        expect(
          kitchenCanceled &&
            kitchenDone &&
            kitchenInProgress &&
            gardenDoing &&
            gardenDone &&
            gardenTodo,
        ).toBeTruthy();

        // 1) Completing an archived canceled-fallback item clears canceledStatusFallback
        const idea1 = core.createItem({
          spaceId: kitchen.space.id,
          title: "Completed later",
          statusId: kitchenCanceled?.id,
        });
        core.updateItem(idea1.id, { spaceId: garden.space.id });
        expect(core.getItem(idea1.id)?.meta.canceledStatusFallback).toBe(true);
        core.updateItem(idea1.id, { completedAt: core.nowIso() });
        expect(core.getItem(idea1.id)?.meta.canceledStatusFallback).toBeUndefined();

        const moved1 = core.updateItem(idea1.id, { spaceId: kitchen.space.id });
        expect(moved1.statusId).toBe(kitchenDone?.id);
        expect(moved1.completedAt).not.toBeNull();
        expect(moved1.archivedAt).not.toBeNull();

        // 2) Explicitly changing status on an archived canceled-fallback item clears canceledStatusFallback
        const idea2 = core.createItem({
          spaceId: kitchen.space.id,
          title: "Repurposed later",
          statusId: kitchenCanceled?.id,
        });
        core.updateItem(idea2.id, { spaceId: garden.space.id });
        core.updateItem(idea2.id, { statusId: gardenDoing?.id });
        expect(core.getItem(idea2.id)?.meta.canceledStatusFallback).toBeUndefined();

        const moved2 = core.updateItem(idea2.id, { spaceId: kitchen.space.id });
        expect(moved2.statusId).toBe(kitchenInProgress?.id);
        expect(moved2.archivedAt).not.toBeNull();

        // 3) Moving a completed No-Space parent & completed No-Space subtask into a Space assigns Done status
        const personalParent = core.createItem({ spaceId: null, title: "Personal done parent" });
        const personalSub = core.createItem({
          spaceId: null,
          parentId: personalParent.id,
          title: "Personal done sub",
        });
        core.updateItem(personalParent.id, { completedAt: core.nowIso() });
        core.updateItem(personalSub.id, { completedAt: core.nowIso() });

        const movedParent = core.updateItem(personalParent.id, { spaceId: garden.space.id });
        expect(movedParent.statusId).toBe(gardenDone?.id);
        expect(movedParent.completedAt).not.toBeNull();
        const movedSub = core.getItem(personalSub.id);
        expect(movedSub?.spaceId).toBe(garden.space.id);
        expect(movedSub?.statusId).toBe(gardenDone?.id);
        expect(movedSub?.completedAt).not.toBeNull();

        // Moving a completed No-Space item while explicitly reopening it gets the open default status
        const reopened = core.createItem({ spaceId: null, title: "Reopen on move" });
        core.updateItem(reopened.id, { completedAt: core.nowIso() });
        const movedOpen = core.updateItem(reopened.id, {
          spaceId: garden.space.id,
          completedAt: null,
        });
        expect(movedOpen.statusId).toBe(gardenTodo?.id);
        expect(movedOpen.completedAt).toBeNull();
      } finally {
        core.close();
      }
    });

    it("archives canceled items moved to Spaces without a canceled status (or No Space) instead of reopening them, and restores canceled when moved back", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
        const garden = core.createSpace({ name: "Garden", template: "blank" });
        const life = core.createSpace({ name: "Life", template: "life_area" });
        const kitchenCanceled = kitchen.statuses.find((s) => s.group === "canceled");
        const lifeDropped = life.statuses.find((s) => s.group === "canceled");
        expect(kitchenCanceled && lifeDropped).toBeTruthy();

        const idea = core.createItem({
          spaceId: kitchen.space.id,
          title: "Old idea",
          statusId: kitchenCanceled?.id,
        });

        // Moving to Life Area (has "Dropped" in canceled group) preserves canceled without archiving
        const inLife = core.updateItem(idea.id, { spaceId: life.space.id });
        expect(inLife.statusId).toBe(lifeDropped?.id);
        expect(inLife.archivedAt).toBeNull();

        // Moving to Garden (Blank: Todo, Doing, Done — no canceled status) archives it instead of reopening!
        const effects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        const inGarden = core.updateItem(
          idea.id,
          { spaceId: garden.space.id },
          { itemEffects: effects },
        );
        expect(effects.archivedBecauseNoCanceledStatus).toBe(true);
        expect(inGarden.spaceId).toBe(garden.space.id);
        expect(inGarden.archivedAt).not.toBeNull();
        // Must NOT show as an open item in Garden!
        expect(core.listItems({ spaceId: garden.space.id, includeCompleted: false })).toEqual([]);
        expect(
          core.getBootstrap().spaces.find((s) => s.space.id === garden.space.id)?.itemCount,
        ).toBe(0);

        // Moving it back to Kitchen (which HAS a canceled status) restores it as Canceled (unarchived)
        const backInKitchen = core.updateItem(idea.id, { spaceId: kitchen.space.id });
        expect(backInKitchen.statusId).toBe(kitchenCanceled?.id);
        expect(backInKitchen.archivedAt).toBeNull();

        // Moving canceled item to a Space without a canceled status archives it cleanly
        const noCanceledEffects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        const inGardenAgain = core.updateItem(
          idea.id,
          { spaceId: garden.space.id },
          { itemEffects: noCanceledEffects },
        );
        expect(noCanceledEffects.archivedBecauseNoCanceledStatus).toBe(true);
        expect(inGardenAgain.spaceId).toBe(garden.space.id);
        expect(inGardenAgain.archivedAt).not.toBeNull();
        expect(core.getBootstrap().counts.intake).toBe(0);
        expect(core.getBootstrap().counts.later).toBe(0);

        // Undo brings it right back to Kitchen as Canceled & unarchived
        const ev = core
          .listEvents({ limit: 5 })
          .find((e) => e.action === "item.updated" && e.entityId === idea.id);
        core.undoEvent(ev?.id ?? "");
        expect(core.getItem(idea.id)?.spaceId).toBe(kitchen.space.id);
        expect(core.getItem(idea.id)?.statusId).toBe(kitchenCanceled?.id);
        expect(core.getItem(idea.id)?.archivedAt).toBeNull();
      } finally {
        core.close();
      }
    });

    it("detaches parentId if a subtask is directly moved to a different Space via API", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const spA = core.createSpace({ name: "A", template: "project" });
        const spB = core.createSpace({ name: "B", template: "project" });
        const parent = core.createItem({ spaceId: spA.space.id, title: "Parent" });
        const sub = core.createItem({ spaceId: spA.space.id, parentId: parent.id, title: "Sub" });

        const moved = core.updateItem(sub.id, { spaceId: spB.space.id });
        expect(moved.spaceId).toBe(spB.space.id);
        expect(moved.parentId).toBeNull();
      } finally {
        core.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // #104: Archiving, canceling, or completing an item handles subtasks cleanly
  // -------------------------------------------------------------------------

  describe("#104 Archiving, canceling, and completing items with subtasks", () => {
    it("archives all unarchived subtasks (open, completed, and canceled) with the parent and restores them together, while leaving previously-archived subtasks untouched", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space, statuses } = core.createSpace({ name: "Bike shed", template: "project" });
        const doneStatus = statuses.find((s) => s.group === "done");
        const canceledStatus = statuses.find((s) => s.group === "canceled");
        const todayKey = core.todayDateKey();

        const parent = core.createItem({ spaceId: space.id, title: "Overhaul the bike" });
        const openSub1 = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "True the wheels",
          scheduledFor: todayKey,
          waitingOn: "me",
        });
        const openSub2 = core.createItem({
          spaceId: space.id,
          parentId: openSub1.id,
          title: "Find spoke wrench",
          scheduledFor: todayKey,
        });
        const doneSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Clean the chain",
          statusId: doneStatus?.id,
        });
        const canceledSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Add basket",
          statusId: canceledStatus?.id,
        });
        const preArchivedSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Old paint idea",
        });
        core.updateItem(preArchivedSub.id, { archivedAt: "2026-12-20T10:00:00.000Z" });

        // Archive parent -> cascades to ALL 4 unarchived descendants (open, completed, and canceled) in ONE batch
        const archiveEffects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(
          parent.id,
          { archivedAt: core.nowIso(), waitingOn: null },
          { itemEffects: archiveEffects },
        );
        expect(archiveEffects.affectedSubtasks).toBe(4);
        expect(core.getItem(openSub1.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(openSub1.id)?.waitingOn).toBeNull();
        expect(core.getItem(openSub2.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(doneSub.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(doneSub.id)?.meta.archivedWithParentId).toBe(parent.id);
        expect(core.getItem(canceledSub.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(canceledSub.id)?.meta.archivedWithParentId).toBe(parent.id);
        expect(core.getItem(preArchivedSub.id)?.archivedAt).toBe("2026-12-20T10:00:00.000Z");
        // Today no longer shows archived subtasks!
        const todayAfterArchive = core.getTodaySummary(todayKey);
        expect(todayAfterArchive.scheduledItems.map((i) => i.id)).not.toContain(openSub1.id);
        expect(todayAfterArchive.needsMeItems.map((i) => i.id)).not.toContain(openSub1.id);

        // Restoring parent restores all 4 subtasks archived with it, NOT preArchivedSub!
        const restoreEffects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(parent.id, { archivedAt: null }, { itemEffects: restoreEffects });
        expect(restoreEffects.affectedSubtasks).toBe(4);
        expect(core.getItem(openSub1.id)?.archivedAt).toBeNull();
        expect(core.getItem(openSub2.id)?.archivedAt).toBeNull();
        expect(core.getItem(doneSub.id)?.archivedAt).toBeNull();
        expect(core.getItem(doneSub.id)?.meta.archivedWithParentId).toBeUndefined();
        expect(core.getItem(canceledSub.id)?.archivedAt).toBeNull();
        expect(core.getItem(canceledSub.id)?.meta.archivedWithParentId).toBeUndefined();
        expect(core.getItem(preArchivedSub.id)?.archivedAt).toBe("2026-12-20T10:00:00.000Z");

        // Undo the restore -> re-archives parent + all 4 subtasks in one step!
        const restoreEv = core
          .listEvents({ limit: 10 })
          .find((e) => e.action === "item.updated" && e.entityId === parent.id);
        expect(restoreEv?.batchId).toBeTruthy();
        core.undoBatch(restoreEv?.batchId ?? "");
        expect(core.getItem(parent.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(openSub1.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(openSub2.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(doneSub.id)?.archivedAt).not.toBeNull();
        expect(core.getItem(canceledSub.id)?.archivedAt).not.toBeNull();
      } finally {
        core.close();
      }
    });

    it("cancels open subtasks with their parent in one undoable batch (and via bulkUpdateItems)", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space, statuses } = core.createSpace({ name: "Bike shed", template: "project" });
        const todo = statuses.find((s) => s.group === "todo");
        const done = statuses.find((s) => s.group === "done");
        const canceled = statuses.find((s) => s.group === "canceled");
        expect(todo && done && canceled).toBeTruthy();

        const parent = core.createItem({
          spaceId: space.id,
          title: "Overhaul the bike",
          statusId: todo?.id,
          waitingOn: "me",
          waitingNote: "Check rim size",
        });
        const openSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "True the wheels",
          statusId: todo?.id,
          waitingOn: "me",
          waitingNote: "Borrow stand",
        });
        const doneSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Oil chain",
          statusId: done?.id,
        });

        const effects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(parent.id, { statusId: canceled?.id }, { itemEffects: effects });
        expect(effects.affectedSubtasks).toBe(1);
        expect(core.getItem(parent.id)?.waitingOn).toBeNull();
        expect(core.getItem(parent.id)?.waitingNote).toBeNull();
        expect(core.getItem(openSub.id)?.statusId).toBe(canceled?.id);
        expect(core.getItem(openSub.id)?.waitingOn).toBeNull();
        expect(core.getItem(openSub.id)?.waitingNote).toBeNull();
        expect(core.getItem(doneSub.id)?.statusId).toBe(done?.id);

        // Single-row History undo (`undoChange`) brings back parent AND subtask together (with waitingOn!)
        const cancelEv = core
          .listEvents({ limit: 10 })
          .find((e) => e.action === "item.updated" && e.entityId === parent.id);
        core.undoChange(cancelEv?.id ?? "");
        expect(core.getItem(parent.id)?.statusId).toBe(todo?.id);
        expect(core.getItem(parent.id)?.waitingOn).toBe("me");
        expect(core.getItem(openSub.id)?.statusId).toBe(todo?.id);
        expect(core.getItem(openSub.id)?.waitingOn).toBe("me");

        // Bulk cancel does the exact same thing
        const bulkRes = core.bulkUpdateItems({
          ids: [parent.id],
          patch: { statusId: canceled?.id },
        });
        expect(bulkRes.updatedCount).toBe(1);
        expect(bulkRes.affectedSubtasks).toBe(1);
        expect(core.getItem(openSub.id)?.statusId).toBe(canceled?.id);
      } finally {
        core.close();
      }
    });

    it("leaves open subtasks untouched when completing parent and reports openSubtaskIds (Option ii)", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space, statuses } = core.createSpace({ name: "Bike shed", template: "project" });
        const done = statuses.find((s) => s.group === "done");
        const parent = core.createItem({ spaceId: space.id, title: "Overhaul the bike" });
        const openSub1 = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "True the wheels",
        });
        const openSub2 = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Replace brake pads",
        });
        const doneSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Clean frame",
          statusId: done?.id,
        });

        const effects = {
          affectedSubtasks: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(parent.id, { completedAt: core.nowIso() }, { itemEffects: effects });

        expect(core.getItem(parent.id)?.completedAt).not.toBeNull();
        expect(core.getItem(openSub1.id)?.completedAt).toBeNull();
        expect(core.getItem(openSub2.id)?.completedAt).toBeNull();
        expect(core.getItem(doneSub.id)?.completedAt).not.toBeNull();
        expect(effects.openSubtaskIds.sort()).toEqual([openSub1.id, openSub2.id].sort());
      } finally {
        core.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // #75: Trash Restore brings back co-deleted subtasks, cycle links & plain warnings
  // -------------------------------------------------------------------------

  describe("#75 Complete Trash Restore and plain-language warnings", () => {
    it("restores co-deleted subtasks with their parent (not earlier-deleted ones) in one undoable batch", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space } = core.createSpace({ name: "Bakery", template: "project" });
        const parent = core.createItem({ spaceId: space.id, title: "Plan the opening day" });
        const sub1 = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Order napkins",
        });
        const sub2 = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Print menus",
        });
        const earlierDeletedSub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: "Hire DJ",
        });

        // Delete one subtask earlier (separate batch), then delete parent + remaining 2 subtasks
        core.deleteItem(earlierDeletedSub.id);
        core.deleteItem(parent.id);

        // Trash lists parent info on subtasks
        const trash = core.listTrash({ entityType: "item" });
        const subEntry = trash.find((e) => e.id === sub1.id);
        expect(subEntry?.parentId).toBe(parent.id);
        expect(subEntry?.parentTitle).toBe("Plan the opening day");
        expect(subEntry?.parentDeleted).toBe(true);

        // Restore parent -> restores parent + sub1 + sub2 (NOT earlierDeletedSub!), preserving parentId!
        const restored = core.restoreFromTrash({ entityType: "item", id: parent.id });
        expect(restored.restoredSubtaskCount).toBe(2);
        expect(restored.warnings).toEqual([]);
        expect(core.getItem(parent.id)).toBeTruthy();
        expect(core.getItem(sub1.id)?.parentId).toBe(parent.id);
        expect(core.getItem(sub2.id)?.parentId).toBe(parent.id);
        expect(core.getItem(earlierDeletedSub.id)).toBeNull();

        // One undoBatch puts parent + both subtasks right back in Trash!
        expect(restored.batchId).toBeTruthy();
        core.undoBatch(restored.batchId ?? "");
        expect(core.getItem(parent.id)).toBeNull();
        expect(core.getItem(sub1.id)).toBeNull();
        expect(core.getItem(sub2.id)).toBeNull();

        // Restoring a subtask with includeParent: true restores parent + co-deleted subtasks together!
        const restoredBoth = core.restoreFromTrash({
          entityType: "item",
          id: sub1.id,
          includeParent: true,
        });
        expect(restoredBoth.id).toBe(parent.id);
        expect(restoredBoth.restoredSubtaskCount).toBe(2);
        expect(core.getItem(parent.id)).toBeTruthy();
        expect(core.getItem(sub1.id)?.parentId).toBe(parent.id);
        expect(core.getItem(sub2.id)?.parentId).toBe(parent.id);
      } finally {
        core.close();
      }
    });

    it("restoring a cycle re-links items detached when it was deleted unless they moved to another cycle", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space } = core.createSpace({ name: "Bakery", template: "project" });
        const cycle1 = core.createCycle({
          spaceId: space.id,
          name: "Opening week",
          startDate: "2026-12-21",
          endDate: "2026-12-27",
        });
        const cycle2 = core.createCycle({
          spaceId: space.id,
          name: "Week two",
          startDate: "2026-12-28",
          endDate: "2027-01-03",
        });
        const item1 = core.createItem({
          spaceId: space.id,
          title: "Test ovens",
          cycleId: cycle1.id,
        });
        const item2 = core.createItem({
          spaceId: space.id,
          title: "Order flour",
          cycleId: cycle1.id,
        });

        core.deleteCycle(cycle1.id);
        expect(core.getItem(item1.id)?.cycleId).toBeNull();
        expect(core.getItem(item2.id)?.cycleId).toBeNull();

        // Move item2 into another cycle before restoring cycle1
        core.updateItem(item2.id, { cycleId: cycle2.id });

        const restored = core.restoreFromTrash({ entityType: "cycle", id: cycle1.id });
        expect(restored.relinkedItemCount).toBe(1);
        expect(core.getItem(item1.id)?.cycleId).toBe(cycle1.id);
        expect(core.getItem(item2.id)?.cycleId).toBe(cycle2.id);

        // Undo reverts both the re-link and the cycle restore
        expect(restored.batchId).toBeTruthy();
        core.undoBatch(restored.batchId ?? "");
        expect(core.getCycle(cycle1.id)).toBeNull();
        expect(core.getItem(item1.id)?.cycleId).toBeNull();
        expect(core.getItem(item2.id)?.cycleId).toBe(cycle2.id);
      } finally {
        core.close();
      }
    });

    it("produces plain-language warnings for detached parent, missing cycle, deleted labels, and missing status", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space, statuses } = core.createSpace({ name: "Bakery", template: "project" });
        const other = core.createSpace({ name: "Other", template: "project" });
        const inProgress = statuses.find((s) => s.group === "in_progress");
        const foreignStatus = other.statuses.find((s) => s.group === "todo");
        const cycle = core.createCycle({
          spaceId: space.id,
          name: "Opening week",
          startDate: "2026-12-21",
          endDate: "2026-12-27",
        });
        const label = core.createLabel({ spaceId: space.id, name: "urgent", color: "#ef4444" });
        const parent = core.createItem({ spaceId: space.id, title: "Plan the opening day" });
        const child = core.createItem({
          spaceId: space.id,
          title: "Buy flour",
          parentId: parent.id,
          statusId: inProgress?.id,
          cycleId: cycle.id,
          labelIds: [label.id],
        });

        core.deleteItem(child.id);
        core.deleteItem(parent.id);
        core.deleteCycle(cycle.id);
        core.deleteLabel(label.id);
        // Simulate a soft-deleted item whose status no longer belongs to its Space
        core.conn.db
          .prepare("UPDATE items SET status_id = ? WHERE id = ?")
          .run(foreignStatus?.id ?? null, child.id);

        const restored = core.restoreFromTrash({ entityType: "item", id: child.id });
        expect(restored.warnings).toEqual([
          'Its status is gone, so it\'s in "Todo" now.',
          'It was a subtask of "Plan the opening day", which is in the trash. It\'s an item of its own now.',
          'Its cycle "Opening week" is gone, so it\'s in no cycle.',
          'The label "urgent" is gone.',
        ]);
      } finally {
        core.close();
      }
    });

    it("detaches a restored subtask when its parent moved to another Space (or left its Space) while it was in Trash", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
        const garden = core.createSpace({ name: "Garden", template: "project" });
        const parent = core.createItem({ spaceId: kitchen.space.id, title: "Plan the party" });
        const sub1 = core.createItem({
          spaceId: kitchen.space.id,
          parentId: parent.id,
          title: "Buy candles",
        });
        const sub2 = core.createItem({
          spaceId: kitchen.space.id,
          parentId: parent.id,
          title: "Order napkins",
        });

        core.deleteItem(sub1.id);
        core.deleteItem(sub2.id);

        // Parent moves to Garden while sub1 is in Trash
        core.updateItem(parent.id, { spaceId: garden.space.id });
        const restored1 = core.restoreFromTrash({ entityType: "item", id: sub1.id });
        expect(core.getItem(sub1.id)?.parentId).toBeNull();
        expect(core.getItem(sub1.id)?.spaceId).toBe(kitchen.space.id);
        expect(restored1.warnings).toEqual([
          'It was a subtask of "Plan the party", which moved to another Space. It\'s an item of its own now.',
        ]);

        // Parent moves to another Space while sub2 is in Trash
        const loft = core.createSpace({ name: "Loft", template: "project" });
        core.updateItem(parent.id, { spaceId: loft.space.id });
        const restored2 = core.restoreFromTrash({ entityType: "item", id: sub2.id });
        expect(core.getItem(sub2.id)?.parentId).toBeNull();
        expect(core.getItem(sub2.id)?.spaceId).toBe(kitchen.space.id);
        expect(restored2.warnings).toEqual([
          'It was a subtask of "Plan the party", which moved to another Space. It\'s an item of its own now.',
        ]);
      } finally {
        core.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // #91: Backups retention, pre-restore pruning & local delete
  // -------------------------------------------------------------------------

  describe("#91 Backups same-day retention, pre-restore pruning, and deletion", () => {
    it("preserves the day's earliest (morning auto) backup when 4+ backups are created on the same day", () => {
      const dir = makeTempDir("b4work-backup-ret-");
      const dbPath = join(dir, "state.sqlite");
      let now = new Date(2026, 11, 22, 8, 0, 0);
      const core = new B4WorkCore(dbPath, { clock: () => now });
      try {
        core.createItem({ title: "Morning state" });
        const morning = createSqliteBackup(core);

        now = new Date(2026, 11, 22, 10, 0, 0);
        const mid1 = createSqliteBackup(core);

        now = new Date(2026, 11, 22, 11, 0, 0);
        const mid2 = createSqliteBackup(core);

        now = new Date(2026, 11, 22, 14, 0, 0);
        const manual3 = createSqliteBackup(core);

        // After 4th backup: morning + mid2 + manual3 kept; mid1 pruned!
        const after4 = listBackups(dbPath).map((b) => b.filename);
        expect(after4).toEqual([manual3.filename, mid2.filename, morning.filename]);
        expect(after4).not.toContain(mid1.filename);

        now = new Date(2026, 11, 22, 16, 0, 0);
        const manual4 = createSqliteBackup(core);

        // After 5th backup: morning + manual3 + manual4 kept; mid2 pruned!
        expect(listBackups(dbPath).map((b) => b.filename)).toEqual([
          manual4.filename,
          manual3.filename,
          morning.filename,
        ]);
      } finally {
        core.close();
      }
    });

    it("keeps all pre-restore copies across 6+ restores and 21+ calendar days away, pruning only past 14 valid backup-days (#153)", async () => {
      const dir = makeTempDir("b4work-prerestore-prune-");
      const dbPath = join(dir, "state.sqlite");
      let now = new Date(2026, 10, 1, 9, 0, 0); // 2026-11-01
      const core = new B4WorkCore(dbPath, { clock: () => now });
      try {
        // Day 1: create an initial backup, add unsaved work, and restore 7 times in a row
        const initialSnap = createSqliteBackup(core);
        const backupsDir = getBackupsDir(dbPath) ?? "";
        const initialSnapPath = join(backupsDir, initialSnap.filename);

        core.createItem({ title: "Important unsaved work before first restore" });
        const preRestoreNames: string[] = [];
        for (let i = 0; i < 7; i += 1) {
          now = new Date(2026, 10, 1, 10, i, 0);
          await core.restoreBackup(initialSnapPath);
          const safety = core.getLastRestore()?.safetyCopyFilename;
          expect(safety).toBeTruthy();
          if (safety) preRestoreNames.push(safety);
        }

        // All 7 pre-restore copies — especially the 1st with unsaved work — MUST still exist!
        expect(preRestoreNames).toHaveLength(7);
        for (const name of preRestoreNames) {
          expect(existsSync(join(backupsDir, name))).toBe(true);
        }
        const firstCopyReport = verifySqliteBackup(join(backupsDir, preRestoreNames[0] ?? ""));
        expect(firstCopyReport.ok).toBe(true);
        expect(firstCopyReport.counts.items).toBe(1);

        // Also add a corrupt pre-restore copy with sidecars on Day 1
        const oldCorrupt = "b4work-pre-restore-corrupt-2026-11-01-080000.sqlite";
        writeFileSync(join(backupsDir, oldCorrupt), "old");
        writeFileSync(join(backupsDir, `${oldCorrupt}-wal`), "wal");
        writeFileSync(join(backupsDir, `${oldCorrupt}-shm`), "shm");

        // Away for 25 calendar days (2026-11-26): only 2 valid backup-days have occurred (< 14).
        now = new Date(2026, 10, 26, 9, 0, 0);
        createSqliteBackup(core);
        expect(existsSync(join(backupsDir, preRestoreNames[0] ?? ""))).toBe(true);
        expect(existsSync(join(backupsDir, oldCorrupt))).toBe(true);

        // Create 12 more valid backup-days (Nov 27 .. Dec 8 -> 14 total valid backup-days including Nov 1).
        // Still only 13 backup-days newer than Nov 1, so Nov 1 copies MUST remain!
        for (let offset = 1; offset <= 12; offset += 1) {
          now = new Date(2026, 10, 26 + offset, 9, 0, 0);
          createSqliteBackup(core);
        }
        expect(existsSync(join(backupsDir, preRestoreNames[0] ?? ""))).toBe(true);
        expect(existsSync(join(backupsDir, oldCorrupt))).toBe(true);

        // Create a pre-restore copy on Nov 26 (only 12 backup-days newer than it so far)
        const midPreRestore = "b4work-pre-restore-2026-11-26-120000.sqlite";
        writeFileSync(
          join(backupsDir, midPreRestore),
          Buffer.concat([Buffer.from("SQLite format 3\0", "ascii"), Buffer.alloc(128, 0)]),
        );

        // 15th valid backup-day (Dec 9): now 14 valid backup-days occurred strictly after Nov 1!
        // Nov 1 pre-restore copies (and corrupt sidecars) ARE pruned; Nov 26 copy stays!
        now = new Date(2026, 11, 9, 9, 0, 0);
        createSqliteBackup(core);
        for (const name of preRestoreNames) {
          expect(existsSync(join(backupsDir, name))).toBe(false);
        }
        expect(existsSync(join(backupsDir, oldCorrupt))).toBe(false);
        expect(existsSync(join(backupsDir, `${oldCorrupt}-wal`))).toBe(false);
        expect(existsSync(join(backupsDir, `${oldCorrupt}-shm`))).toBe(false);
        expect(existsSync(join(backupsDir, midPreRestore))).toBe(true);
      } finally {
        core.close();
      }
    });

    it("prunes pre-restore copies at 14 backup-days independently of createSqliteBackup maxBackups", () => {
      const dir = makeTempDir("b4work-prerestore-indep-");
      const dbPath = join(dir, "state.sqlite");
      let now = new Date(2026, 10, 1, 9, 0, 0);
      const core = new B4WorkCore(dbPath, { clock: () => now });
      try {
        const snap = createSqliteBackup(core, { maxBackups: 30 });
        const backupsDir = getBackupsDir(dbPath) ?? "";
        const day1Pre = "b4work-pre-restore-2026-11-01-100000.sqlite";
        writeFileSync(join(backupsDir, day1Pre), "snap");
        expect(snap.filename).toContain("2026-11-01");

        // Passing maxBackups: 3 does NOT prune day1Pre after only 4 days
        for (let d = 2; d <= 5; d += 1) {
          now = new Date(2026, 10, d, 9, 0, 0);
          createSqliteBackup(core, { maxBackups: 3 });
        }
        expect(existsSync(join(backupsDir, day1Pre))).toBe(true);

        // Passing maxBackups: 30 STILL prunes day1Pre once 14 valid backup-days occur after it
        for (let d = 6; d <= 19; d += 1) {
          now = new Date(2026, 10, d, 9, 0, 0);
          createSqliteBackup(core, { maxBackups: 30 });
        }
        expect(existsSync(join(backupsDir, day1Pre))).toBe(false);
        expect(prunePreRestoreBackups(dbPath, backupsDir)).toEqual([]);
      } finally {
        core.close();
      }
    });

    it("deleteSqliteBackup deletes a local backup, clears matching safetyCopyFilename, and rejects invalid/missing names", async () => {
      const dir = makeTempDir("b4work-backup-del-");
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      try {
        core.createItem({ title: "Before restore" });
        const snap = createSqliteBackup(core);
        const backupsDir = getBackupsDir(dbPath) ?? "";

        await core.restoreBackup(join(backupsDir, snap.filename));
        const safetyName = core.getLastRestore()?.safetyCopyFilename;
        expect(safetyName).toBeTruthy();

        const res = deleteSqliteBackup(core, safetyName ?? "");
        expect(res).toEqual({ deleted: true, filename: safetyName });
        expect(existsSync(join(backupsDir, safetyName ?? ""))).toBe(false);
        expect(core.getLastRestore()?.safetyCopyFilename).toBeNull();

        expect(() => deleteSqliteBackup(core, "../state.sqlite")).toThrow(B4WorkError);
        expect(() => deleteSqliteBackup(core, "b4work-2026-01-01-000000.sqlite")).toThrow(
          /Backup not found/,
        );
      } finally {
        core.close();
      }
    });

    it("deleteSqliteBackup propagates unlink errors and keeps last_restore.safetyCopyFilename intact", async () => {
      if (process.platform === "win32" || process.getuid?.() === 0) return;
      const dir = makeTempDir("b4work-backup-del-err-");
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      const backupsDir = getBackupsDir(dbPath) ?? "";
      try {
        core.createItem({ title: "Protected snapshot" });
        const snap = createSqliteBackup(core);
        await core.restoreBackup(join(backupsDir, snap.filename));
        const safetyName = core.getLastRestore()?.safetyCopyFilename ?? "";
        expect(safetyName).toBeTruthy();

        chmodSync(backupsDir, 0o555);
        try {
          expect(() => deleteSqliteBackup(core, safetyName)).toThrow();
          expect(existsSync(join(backupsDir, safetyName))).toBe(true);
          expect(core.getLastRestore()?.safetyCopyFilename).toBe(safetyName);
        } finally {
          chmodSync(backupsDir, 0o755);
        }
      } finally {
        core.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // #157: Moving items takes along same-Space linked pages, reports dropped
  // labels/cycles, and Space deletion warns about pages belonging to items elsewhere
  // -------------------------------------------------------------------------

  describe("#157 Linked pages on Space move, dropped labels/cycles, and Space delete info", () => {
    it("moves a same-Space linked page with its item in one Undo batch and survives deleting the old Space", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const oldFlat = core.createSpace({ name: "Old flat", template: "project" });
        const newFlat = core.createSpace({ name: "New flat", template: "project" });

        const item = core.createItem({
          spaceId: oldFlat.space.id,
          title: "Measure the rooms",
        });
        const page = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Measure the rooms · Notes",
          contentMd: "Kitchen: 3.40 by 2.80",
          linkedItemId: item.id,
        });

        const effects = {
          affectedSubtasks: 0,
          movedPagesCount: 0,
          droppedLabels: [] as string[],
          droppedCycleName: null as string | null,
          droppedCycles: [] as string[],
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(item.id, { spaceId: newFlat.space.id }, { itemEffects: effects });

        expect(effects.movedPagesCount).toBe(1);
        expect(core.getItem(item.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(page.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.listLinkedPagesForItem(item.id)).toMatchObject([
          { id: page.id, spaceId: newFlat.space.id },
        ]);

        // Deleting Old flat leaves the moved page intact
        core.deleteSpace(oldFlat.space.id);
        expect(core.getPage(page.id)?.contentMd).toBe("Kitchen: 3.40 by 2.80");
        expect(core.listLinkedPagesForItem(item.id).map((p) => p.id)).toEqual([page.id]);

        // Restore Old flat, then a single ⌘Z restores both item and page together
        core.restoreFromTrash({ entityType: "space", id: oldFlat.space.id });
        // Undo the Space restore and Space delete first so the move is latest, or undo the move batch directly
        const moveEv = core
          .listEvents({ limit: 30 })
          .find((e) => e.action === "item.updated" && e.entityId === item.id);
        const pageEv = core
          .listEvents({ limit: 30 })
          .find((e) => e.action === "page.updated" && e.entityId === page.id);
        expect(moveEv?.batchId).toBeTruthy();
        expect(pageEv?.batchId).toBe(moveEv?.batchId);

        core.undoBatch(moveEv?.batchId ?? "");
        expect(core.getItem(item.id)?.spaceId).toBe(oldFlat.space.id);
        expect(core.getPage(page.id)?.spaceId).toBe(oldFlat.space.id);

        // Redo moves both forward again
        core.redoBatch(moveEv?.batchId ?? "");
        expect(core.getItem(item.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(page.id)?.spaceId).toBe(newFlat.space.id);

        // Single-event History undo (undoChange) on the item move also reverts the page
        const freshMove = core.updateItem(item.id, { spaceId: oldFlat.space.id });
        expect(freshMove.spaceId).toBe(oldFlat.space.id);
        expect(core.getPage(page.id)?.spaceId).toBe(oldFlat.space.id);
        const backEv = core
          .listEvents({ limit: 10 })
          .find((e) => e.action === "item.updated" && e.entityId === item.id);
        core.undoChange(backEv?.id ?? "");
        expect(core.getItem(item.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(page.id)?.spaceId).toBe(newFlat.space.id);
      } finally {
        core.close();
      }
    });

    it("moves linked pages of nested subtasks with the parent and restores all in one ⌘Z", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const oldFlat = core.createSpace({ name: "Old flat", template: "project" });
        const newFlat = core.createSpace({ name: "New flat", template: "project" });

        const parent = core.createItem({ spaceId: oldFlat.space.id, title: "Move flat" });
        const sub = core.createItem({
          spaceId: oldFlat.space.id,
          parentId: parent.id,
          title: "Measure kitchen",
        });
        const grand = core.createItem({
          spaceId: oldFlat.space.id,
          parentId: sub.id,
          title: "Check fridge gap",
        });

        const parentPage = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Move flat · Notes",
          linkedItemId: parent.id,
        });
        const subPage = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Measure kitchen · Notes",
          linkedItemId: sub.id,
        });
        const grandPage = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Fridge specs",
          linkedItemId: grand.id,
        });

        const effects = {
          affectedSubtasks: 0,
          movedPagesCount: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(parent.id, { spaceId: newFlat.space.id }, { itemEffects: effects });

        expect(effects.affectedSubtasks).toBe(2);
        expect(effects.movedPagesCount).toBe(3);
        expect(core.getPage(parentPage.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(subPage.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(grandPage.id)?.spaceId).toBe(newFlat.space.id);

        // One global ⌘Z brings parent, subtasks, and all 3 pages back to Old flat
        const undone = core.undoLatestUserAction();
        expect(undone?.kind).toBe("batch");
        expect(core.getItem(parent.id)?.spaceId).toBe(oldFlat.space.id);
        expect(core.getItem(sub.id)?.spaceId).toBe(oldFlat.space.id);
        expect(core.getItem(grand.id)?.spaceId).toBe(oldFlat.space.id);
        expect(core.getPage(parentPage.id)?.spaceId).toBe(oldFlat.space.id);
        expect(core.getPage(subPage.id)?.spaceId).toBe(oldFlat.space.id);
        expect(core.getPage(grandPage.id)?.spaceId).toBe(oldFlat.space.id);
      } finally {
        core.close();
      }
    });

    it("leaves pages living in a third Space, daily logs, and deleted pages where they are", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const oldFlat = core.createSpace({ name: "Old flat", template: "project" });
        const newFlat = core.createSpace({ name: "New flat", template: "project" });
        const archive = core.createSpace({ name: "Archive", template: "project" });

        const item = core.createItem({ spaceId: oldFlat.space.id, title: "Buy curtains" });
        const sameSpacePage = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Curtain measurements",
          linkedItemId: item.id,
        });
        const thirdSpacePage = core.createPage({
          spaceId: archive.space.id,
          title: "Fabric samples",
          linkedItemId: item.id,
        });
        const dailyLog = core.createPage({
          spaceId: oldFlat.space.id,
          kind: "daily_log",
          dateKey: "2026-12-26",
          title: "Dec 26",
          linkedItemId: item.id,
        });
        const deletedPage = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Old draft",
          linkedItemId: item.id,
        });
        core.deletePage(deletedPage.id);

        const effects = {
          affectedSubtasks: 0,
          movedPagesCount: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(item.id, { spaceId: newFlat.space.id }, { itemEffects: effects });

        expect(effects.movedPagesCount).toBe(1);
        expect(core.getPage(sameSpacePage.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(thirdSpacePage.id)?.spaceId).toBe(archive.space.id);
        expect(core.getPage(dailyLog.id)?.spaceId).toBe(oldFlat.space.id);
        expect(
          core.conn.db.prepare("SELECT space_id FROM pages WHERE id = ?").get(deletedPage.id),
        ).toEqual({ space_id: oldFlat.space.id });
      } finally {
        core.close();
      }
    });

    it("keeps linked pages in the source Space when Pages is off in the destination Space", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const oldFlat = core.createSpace({ name: "Old flat", template: "project" });
        const newFlat = core.createSpace({ name: "New flat", template: "project" });
        core.setModuleConfig("pages", { globalMode: "per_space" });
        core.setModuleConfig("pages", { spaceId: oldFlat.space.id, enabled: true });

        const item = core.createItem({ spaceId: oldFlat.space.id, title: "Measure rooms" });
        const page = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Measurements",
          linkedItemId: item.id,
        });

        const effects = {
          affectedSubtasks: 0,
          movedPagesCount: 0,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(item.id, { spaceId: newFlat.space.id }, { itemEffects: effects });

        expect(effects.movedPagesCount).toBe(0);
        expect(core.getItem(item.id)?.spaceId).toBe(newFlat.space.id);
        expect(core.getPage(page.id)?.spaceId).toBe(oldFlat.space.id);
      } finally {
        core.close();
      }
    });

    it("reports dropped Space-local labels and cycle name on move and restores them on Undo", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const bakery = core.createSpace({ name: "Bakery", template: "project" });
        const pantry = core.createSpace({ name: "Pantry", template: "project" });

        const oven = core.createLabel({ spaceId: bakery.space.id, name: "oven", color: "#f97316" });
        const pastry = core.createLabel({
          spaceId: bakery.space.id,
          name: "pastry",
          color: "#a855f7",
        });
        const urgent = core.createLabel({ spaceId: null, name: "urgent", color: "#ef4444" });
        const january = core.createCycle({
          spaceId: bakery.space.id,
          name: "January",
          startDate: "2026-12-20",
          endDate: "2026-12-27",
        });

        const item = core.createItem({
          spaceId: bakery.space.id,
          title: "Order flour",
          labelIds: [oven.id, pastry.id, urgent.id],
          cycleId: january.id,
        });

        const effects = {
          affectedSubtasks: 0,
          movedPagesCount: 0,
          droppedLabels: [] as string[],
          droppedCycleName: null as string | null,
          droppedCycles: [] as string[],
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        core.updateItem(item.id, { spaceId: pantry.space.id }, { itemEffects: effects });

        expect(effects.droppedLabels).toEqual(["oven", "pastry"]);
        expect(effects.droppedCycleName).toBe("January");
        expect(effects.droppedCycles).toEqual(["January"]);
        expect(core.getItem(item.id)?.labelIds).toEqual([urgent.id]);
        expect(core.getItem(item.id)?.cycleId).toBeNull();

        core.undoLatestUserAction();
        expect(core.getItem(item.id)?.spaceId).toBe(bakery.space.id);
        expect(core.getItem(item.id)?.labelIds.sort()).toEqual(
          [oven.id, pastry.id, urgent.id].sort(),
        );
        expect(core.getItem(item.id)?.cycleId).toBe(january.id);
      } finally {
        core.close();
      }
    });

    it("bulk-moving items moves their same-Space linked pages atomically and reports dropped labels/cycles", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const bakery = core.createSpace({ name: "Bakery", template: "project" });
        const pantry = core.createSpace({ name: "Pantry", template: "project" });
        const other = core.createSpace({ name: "Archive", template: "project" });

        const oven = core.createLabel({ spaceId: bakery.space.id, name: "oven", color: "#f97316" });
        const january = core.createCycle({
          spaceId: bakery.space.id,
          name: "January",
          startDate: "2026-12-20",
          endDate: "2026-12-27",
        });

        const item1 = core.createItem({
          spaceId: bakery.space.id,
          title: "Order flour",
          labelIds: [oven.id],
          cycleId: january.id,
        });
        const item2 = core.createItem({
          spaceId: bakery.space.id,
          title: "Order yeast",
          labelIds: [oven.id],
        });
        const page1 = core.createPage({
          spaceId: bakery.space.id,
          title: "Flour suppliers",
          linkedItemId: item1.id,
        });
        const page2 = core.createPage({
          spaceId: bakery.space.id,
          title: "Yeast notes",
          linkedItemId: item2.id,
        });
        const archivePage = core.createPage({
          spaceId: other.space.id,
          title: "Old receipts",
          linkedItemId: item1.id,
        });

        const bulk = core.bulkUpdateItems({
          ids: [item1.id, item2.id],
          patch: { spaceId: pantry.space.id },
        });

        expect(bulk.updatedCount).toBe(2);
        expect(bulk.movedPagesCount).toBe(2);
        expect(bulk.droppedLabels).toEqual(["oven"]);
        expect(bulk.droppedCycles).toEqual(["January"]);
        expect(core.getPage(page1.id)?.spaceId).toBe(pantry.space.id);
        expect(core.getPage(page2.id)?.spaceId).toBe(pantry.space.id);
        expect(core.getPage(archivePage.id)?.spaceId).toBe(other.space.id);

        // One Undo reverts both items, both pages, label, and cycle
        core.undoBatch(bulk.batchId);
        expect(core.getItem(item1.id)?.spaceId).toBe(bakery.space.id);
        expect(core.getItem(item1.id)?.labelIds).toEqual([oven.id]);
        expect(core.getItem(item1.id)?.cycleId).toBe(january.id);
        expect(core.getItem(item2.id)?.spaceId).toBe(bakery.space.id);
        expect(core.getPage(page1.id)?.spaceId).toBe(bakery.space.id);
        expect(core.getPage(page2.id)?.spaceId).toBe(bakery.space.id);
      } finally {
        core.close();
      }
    });

    it("getSpaceDeleteInfo detects pages linked to items in other Spaces and ignores deleted or same-Space entries", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const oldFlat = core.createSpace({ name: "Old flat", template: "project" });
        const newFlat = core.createSpace({ name: "New flat", template: "project" });
        const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
        const gone = core.createSpace({ name: "Gone", template: "project" });

        const sameSpaceItem = core.createItem({ spaceId: oldFlat.space.id, title: "Return keys" });
        const newFlatItem = core.createItem({ spaceId: newFlat.space.id, title: "Measure rooms" });
        const kitchenItem1 = core.createItem({ spaceId: kitchen.space.id, title: "Buy tiles" });
        const kitchenItem2 = core.createItem({ spaceId: kitchen.space.id, title: "Paint wall" });
        const noSpaceItem = core.createItem({ spaceId: null, title: "Call mover" });
        const deletedItem = core.createItem({ spaceId: newFlat.space.id, title: "Old task" });
        const goneItem = core.createItem({ spaceId: gone.space.id, title: "Deleted space task" });

        // Same-Space linked page (should NOT warn)
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Keys note",
          linkedItemId: sameSpaceItem.id,
        });
        // 1 page linked to item in New flat
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Room measurements",
          linkedItemId: newFlatItem.id,
        });
        // 2 pages linked to 2 items in Kitchen
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Tile quotes",
          linkedItemId: kitchenItem1.id,
        });
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Paint shades",
          linkedItemId: kitchenItem2.id,
        });
        // 1 page linked to item with No Space
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Mover phone",
          linkedItemId: noSpaceItem.id,
        });
        // Deleted page linked to New flat item (should NOT warn)
        const delPg = core.createPage({
          spaceId: oldFlat.space.id,
          title: "Trashed note",
          linkedItemId: newFlatItem.id,
        });
        core.deletePage(delPg.id);
        // Page linked to deleted item (should NOT warn)
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Note on deleted task",
          linkedItemId: deletedItem.id,
        });
        core.deleteItem(deletedItem.id);
        // Page linked to item in deleted Space (should NOT warn)
        core.createPage({
          spaceId: oldFlat.space.id,
          title: "Note on gone space task",
          linkedItemId: goneItem.id,
        });
        core.deleteSpace(gone.space.id);

        const info = core.getSpaceDeleteInfo(oldFlat.space.id);
        expect(info.externalLinkedPages).toEqual([
          { spaceId: kitchen.space.id, spaceName: "Kitchen", pageCount: 2, itemCount: 2 },
          { spaceId: newFlat.space.id, spaceName: "New flat", pageCount: 1, itemCount: 1 },
          { spaceId: noSpaceItem.spaceId, spaceName: "Personal", pageCount: 1, itemCount: 1 },
        ]);
        expect(core.getSpaceDeleteInfo(newFlat.space.id)).toEqual({
          externalLinkedPages: [],
          completedItemsCount: 0,
          focusMinutes: 0,
        });
      } finally {
        core.close();
      }
    });

    it("reports detachedFromParentTitle on single subtask move and detachedParents on bulk move (#154)", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const home = core.createSpace({ name: "Home", template: "project" });
        const shop = core.createSpace({ name: "Shop", template: "project" });
        const fence = core.createItem({ spaceId: home.space.id, title: "Paint the fence" });
        const paint = core.createItem({
          spaceId: home.space.id,
          parentId: fence.id,
          title: "Buy the paint",
        });
        const brushes = core.createItem({
          spaceId: home.space.id,
          parentId: fence.id,
          title: "Buy brushes",
        });

        // Single move of a subtask to another Space detaches it and reports detachedFromParentTitle
        const singleEffects = {
          affectedSubtasks: 0,
          movedPagesCount: 0,
          droppedLabels: [] as string[],
          droppedCycleName: null as string | null,
          droppedCycles: [] as string[],
          detachedFromParentTitle: null as string | null,
          archivedBecauseNoCanceledStatus: false,
          openSubtaskIds: [] as string[],
        };
        const movedPaint = core.updateItem(
          paint.id,
          { spaceId: shop.space.id },
          { itemEffects: singleEffects },
        );
        expect(movedPaint.spaceId).toBe(shop.space.id);
        expect(movedPaint.parentId).toBeNull();
        expect(singleEffects.detachedFromParentTitle).toBe("Paint the fence");

        // Bulk move of a subtask without its parent reports detachedParents
        const bulkRes = core.bulkUpdateItems({
          ids: [brushes.id],
          patch: { spaceId: shop.space.id },
        });
        expect(bulkRes.detachedParents).toEqual(["Paint the fence"]);
        expect(core.getItem(brushes.id)?.parentId).toBeNull();

        // Bulk move of a parent TOGETHER with its subtask keeps them linked and omits detachedParents
        const party = core.createItem({ spaceId: home.space.id, title: "Plan the party" });
        const cake = core.createItem({
          spaceId: home.space.id,
          parentId: party.id,
          title: "Order cake",
        });
        const togetherRes = core.bulkUpdateItems({
          ids: [party.id, cake.id],
          patch: { spaceId: shop.space.id },
        });
        expect(togetherRes.detachedParents).toBeUndefined();
        expect(core.getItem(cake.id)?.parentId).toBe(party.id);
      } finally {
        core.close();
      }
    });

    it("restores co-deleted subtasks when a parent+subtask batch was trashed via Undo, and ignores undone older item.deleted batches", () => {
      const core = new B4WorkCore(":memory:");
      try {
        const { space } = core.createSpace({ name: "Workshop", template: "project" });
        const source = core.createItem({
          spaceId: space.id,
          title: "Build shelves",
          repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
          scheduledFor: "2026-12-26",
        });
        const sourceSub = core.createItem({
          spaceId: space.id,
          parentId: source.id,
          title: "Cut pine boards",
        });

        // 1. Duplicate creates parent + subtask in one batch -> Undo trashes both via `event.undone`
        const dup = core.duplicateItem({ id: source.id, includeSubtasks: true });
        expect(dup.subtasks).toHaveLength(1);
        const dupSub = dup.subtasks[0];
        if (!dupSub) throw new Error("Expected duplicated subtask");
        const dupBatchId = core
          .listEvents({ limit: 10 })
          .find((e) => e.entityId === dup.item.id && e.action === "item.created")?.batchId;
        expect(dupBatchId).toBeTruthy();

        core.undoBatch(dupBatchId ?? "");
        expect(core.getItem(dup.item.id)).toBeNull();
        expect(core.getItem(dupSub.id)).toBeNull();

        // Trash restore of the duplicated parent must bring back its co-deleted subtask too!
        const restoredDup = core.restoreFromTrash({ entityType: "item", id: dup.item.id });
        expect(restoredDup.restoredSubtaskCount).toBe(1);
        expect(core.getItem(dup.item.id)?.title).toBe(dup.item.title);
        expect(core.getItem(dupSub.id)?.parentId).toBe(dup.item.id);
        expect(core.listTrash({ entityType: "item" })).toEqual([]);

        // 2. Repeating completion spawns next parent + subtask in one batch -> Undo trashes both via `event.undone`
        const completeBatchId = "repeat-spawn-batch-1";
        core.updateItem(source.id, { completedAt: core.nowIso() }, { batchId: completeBatchId });
        const spawnedParent = core
          .listItems({ spaceId: space.id })
          .find(
            (i) =>
              i.id !== source.id &&
              i.id !== dup.item.id &&
              i.parentId === null &&
              i.title === "Build shelves",
          );
        expect(spawnedParent).toBeDefined();
        const spawnedSub = core
          .listItems({ spaceId: space.id })
          .find((i) => i.parentId === spawnedParent?.id);
        expect(spawnedSub).toBeDefined();

        core.undoBatch(completeBatchId);
        expect(core.getItem(spawnedParent?.id ?? "")).toBeNull();
        expect(core.getItem(spawnedSub?.id ?? "")).toBeNull();

        // Complete source again? No: restore spawned parent directly from Trash after detaching recurrence conflict
        core.updateItem(source.id, { repeatRule: null });
        const restoredSpawn = core.restoreFromTrash({
          entityType: "item",
          id: spawnedParent?.id ?? "",
        });
        expect(restoredSpawn.restoredSubtaskCount).toBe(1);
        expect(core.getItem(spawnedSub?.id ?? "")?.parentId).toBe(spawnedParent?.id);

        // 3. Undone older `item.deleted` batch must NOT falsely link separately-deleted subtasks!
        const oldDelBatch = "old-delete-batch-1";
        core.deleteItem(source.id, { batchId: oldDelBatch });
        expect(core.getItem(source.id)).toBeNull();
        expect(core.getItem(sourceSub.id)).toBeNull();
        // Undo the combined delete so `oldDelBatch` is now undone
        core.undoBatch(oldDelBatch);
        expect(core.getItem(source.id)).not.toBeNull();
        expect(core.getItem(sourceSub.id)).not.toBeNull();

        // Now delete subtask and parent SEPARATELY (distinct single deletions, no shared batch)
        core.deleteItem(sourceSub.id);
        core.deleteItem(source.id);

        // Restoring parent must NOT pull back the separately-deleted subtask by matching the undone oldDelBatch!
        const restoredAlone = core.restoreFromTrash({ entityType: "item", id: source.id });
        expect(restoredAlone.restoredSubtaskCount).toBeUndefined();
        expect(core.getItem(source.id)).not.toBeNull();
        expect(core.getItem(sourceSub.id)).toBeNull();
      } finally {
        core.close();
      }
    });
  });
});
