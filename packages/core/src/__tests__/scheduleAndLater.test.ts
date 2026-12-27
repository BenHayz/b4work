import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const TODAY = "2026-12-27";
const TOMORROW = "2026-12-28";
const NEXT_WEEK = "2027-01-03";
const EARLIER = "2026-12-24";

const tempDirs: string[] = [];

function makeTempDb(name = "schedule-later.sqlite"): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-schedule-later-"));
  tempDirs.push(dir);
  return join(dir, name);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("mutually exclusive scheduledFor and waitingOn='date' (#151)", () => {
  const openCore = () => new B4WorkCore(":memory:", { clock: () => new Date(`${TODAY}T10:00:00`) });

  it("lets the planned day win on createItem when both scheduledFor and waitingOn='date' are set, while keeping person/agent/me", () => {
    const core = openCore();
    try {
      const { space } = core.createSpace({ name: "Workshop", template: "project" });

      const both = core.createItem({
        spaceId: space.id,
        title: "Order hinges",
        scheduledFor: TOMORROW,
        waitingOn: "date",
      });
      expect(both.scheduledFor).toBe(TOMORROW);
      expect(both.waitingOn).toBeNull();
      expect(both.meta.waitingSince).toBeUndefined();

      for (const who of ["other", "agent", "me"] as const) {
        const kept = core.createItem({
          spaceId: space.id,
          title: `Check with ${who}`,
          scheduledFor: TOMORROW,
          waitingOn: who,
        });
        expect(kept.scheduledFor).toBe(TOMORROW);
        expect(kept.waitingOn).toBe(who);
        expect(typeof kept.meta.waitingSince).toBe("string");
      }

      const overview = core.getSpaceOverview(space.id);
      expect(overview?.open.later).toBe(0);
    } finally {
      core.close();
    }
  });

  it("reconciles single-item updates in both directions with full Undo and Redo", () => {
    const core = openCore();
    try {
      const { space } = core.createSpace({ name: "Workshop", template: "project" });

      // 1. Later -> give it a day -> leaves Later, clears waitingNote & waitingSince, Undo restores all
      const parked = core.createItem({
        spaceId: space.id,
        title: "Paint the shed",
        waitingOn: "date",
        waitingNote: "After winter",
      });
      expect(parked.waitingOn).toBe("date");
      expect(parked.waitingNote).toBe("After winter");
      expect(parked.scheduledFor).toBeNull();
      expect(typeof parked.meta.waitingSince).toBe("string");

      const planned = core.updateItem(parked.id, { scheduledFor: TODAY });
      expect(planned.scheduledFor).toBe(TODAY);
      expect(planned.waitingOn).toBeNull();
      expect(planned.waitingNote).toBeNull();
      expect(planned.meta.waitingSince).toBeUndefined();

      expect(core.undoLatestUserAction()?.status).toBe("undone");
      const undonePlan = core.getItem(parked.id);
      expect(undonePlan?.scheduledFor).toBeNull();
      expect(undonePlan?.waitingOn).toBe("date");
      expect(undonePlan?.waitingNote).toBe("After winter");
      expect(typeof undonePlan?.meta.waitingSince).toBe("string");

      expect(core.redoLatestUserAction()?.status).toBe("redone");
      const redonePlan = core.getItem(parked.id);
      expect(redonePlan?.scheduledFor).toBe(TODAY);
      expect(redonePlan?.waitingOn).toBeNull();

      // 2. Scheduled -> put off to Later -> clears day, Undo restores both
      const movedLater = core.updateItem(parked.id, { waitingOn: "date" });
      expect(movedLater.scheduledFor).toBeNull();
      expect(movedLater.waitingOn).toBe("date");
      expect(typeof movedLater.meta.waitingSince).toBe("string");

      expect(core.undoLatestUserAction()?.status).toBe("undone");
      const undoneLater = core.getItem(parked.id);
      expect(undoneLater?.scheduledFor).toBe(TODAY);
      expect(undoneLater?.waitingOn).toBeNull();

      expect(core.redoLatestUserAction()?.status).toBe("redone");
      const redoneLater = core.getItem(parked.id);
      expect(redoneLater?.scheduledFor).toBeNull();
      expect(redoneLater?.waitingOn).toBe("date");

      // 3. Both set in the same update -> the day counts
      const bothAtOnce = core.updateItem(parked.id, {
        scheduledFor: NEXT_WEEK,
        waitingOn: "date",
      });
      expect(bothAtOnce.scheduledFor).toBe(NEXT_WEEK);
      expect(bothAtOnce.waitingOn).toBeNull();

      // 4. Waiting on someone else, an agent, or me keeps its scheduled day
      for (const who of ["other", "agent", "me"] as const) {
        const waiting = core.updateItem(parked.id, { waitingOn: who });
        expect(waiting.scheduledFor).toBe(NEXT_WEEK);
        expect(waiting.waitingOn).toBe(who);
      }

      // Switching from "other" to "date" clears the scheduled day
      core.updateItem(parked.id, { waitingOn: "other" });
      const fromOtherToLater = core.updateItem(parked.id, { waitingOn: "date" });
      expect(fromOtherToLater.scheduledFor).toBeNull();
      expect(fromOtherToLater.waitingOn).toBe("date");
      expect(core.undoLatestUserAction()?.status).toBe("undone");
      expect(core.getItem(parked.id)).toMatchObject({
        scheduledFor: NEXT_WEEK,
        waitingOn: "other",
      });
    } finally {
      core.close();
    }
  });

  it("reconciles bulk updates across mixed items in one batch and supports full and partial Undo", () => {
    const core = openCore();
    try {
      const { space } = core.createSpace({ name: "Workshop", template: "project" });
      const inLater = core.createItem({
        spaceId: space.id,
        title: "Clean gutter",
        waitingOn: "date",
      });
      const withPerson = core.createItem({
        spaceId: space.id,
        title: "Ask Sam about roof",
        waitingOn: "other",
      });
      const needsMe = core.createItem({
        spaceId: space.id,
        title: "Review quote",
        waitingOn: "me",
      });

      // Bulk schedule Today: clears Later, preserves "other" and "me"
      const schedBatch = core.bulkUpdateItems({
        ids: [inLater.id, withPerson.id, needsMe.id],
        patch: { scheduledFor: TODAY },
      });
      expect(schedBatch.updatedCount).toBe(3);
      expect(core.getItem(inLater.id)).toMatchObject({ scheduledFor: TODAY, waitingOn: null });
      expect(core.getItem(withPerson.id)).toMatchObject({
        scheduledFor: TODAY,
        waitingOn: "other",
      });
      expect(core.getItem(needsMe.id)).toMatchObject({ scheduledFor: TODAY, waitingOn: "me" });

      // Undo restores all three cleanly
      core.undoBatch(schedBatch.batchId);
      expect(core.getItem(inLater.id)).toMatchObject({ scheduledFor: null, waitingOn: "date" });
      expect(core.getItem(withPerson.id)).toMatchObject({ scheduledFor: null, waitingOn: "other" });
      expect(core.getItem(needsMe.id)).toMatchObject({ scheduledFor: null, waitingOn: "me" });

      // Re-schedule, then move one item to a new day, then run partial batch undo:
      // must NOT re-introduce scheduledFor + waitingOn="date" on the edited item!
      const schedBatch2 = core.bulkUpdateItems({
        ids: [inLater.id, withPerson.id],
        patch: { scheduledFor: TODAY },
      });
      core.updateItem(inLater.id, { scheduledFor: TOMORROW });
      core.undoBatch(schedBatch2.batchId);
      expect(core.getItem(withPerson.id)).toMatchObject({ scheduledFor: null, waitingOn: "other" });
      const afterPartial = core.getItem(inLater.id);
      expect(afterPartial?.scheduledFor).toBe(TOMORROW);
      expect(afterPartial?.waitingOn).toBeNull();
      expect(afterPartial?.meta.waitingSince).toBeUndefined();

      // Bulk move to Later: clears scheduledFor on every selected item, Undo restores each day
      const a = core.createItem({ spaceId: space.id, title: "Task A", scheduledFor: TODAY });
      const b = core.createItem({
        spaceId: space.id,
        title: "Task B",
        scheduledFor: TOMORROW,
        waitingOn: "other",
      });
      const laterBatch = core.bulkUpdateItems({
        ids: [a.id, b.id],
        patch: { waitingOn: "date" },
      });
      expect(core.getItem(a.id)).toMatchObject({ scheduledFor: null, waitingOn: "date" });
      expect(core.getItem(b.id)).toMatchObject({ scheduledFor: null, waitingOn: "date" });

      core.undoBatch(laterBatch.batchId);
      expect(core.getItem(a.id)).toMatchObject({ scheduledFor: TODAY, waitingOn: null });
      expect(core.getItem(b.id)).toMatchObject({ scheduledFor: TOMORROW, waitingOn: "other" });
    } finally {
      core.close();
    }
  });

  it("clears Later when rolloverItem moves an item to today/tomorrow and when skipping a recurring Later item", () => {
    const core = openCore();
    try {
      const { space } = core.createSpace({ name: "Workshop", template: "project" });
      const item = core.createItem({
        spaceId: space.id,
        title: "Leftover task",
        scheduledFor: EARLIER,
      });
      // Simulate a pre-migration row that somehow had both scheduled_for and waiting_on='date'
      core.conn.db.prepare("UPDATE items SET waiting_on = 'date' WHERE id = ?").run(item.id);

      const rolled = core.rolloverItem({ id: item.id, action: "today" });
      expect(rolled.scheduledFor).toBe(TODAY);
      expect(rolled.waitingOn).toBeNull();

      // Recurring item put off to Later leaves Later when skipped to its next occurrence
      const recurring = core.createItem({
        spaceId: space.id,
        title: "Weekly review",
        waitingOn: "date",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const skipped = core.skipRecurringOccurrence(recurring.id);
      expect(skipped.scheduledFor).not.toBeNull();
      expect(skipped.waitingOn).toBeNull();
    } finally {
      core.close();
    }
  });

  it("migration core:20 clears waiting_on='date' and waitingSince on scheduled items while preserving other waiting states", () => {
    const dbPath = makeTempDb();
    const core1 = new B4WorkCore(dbPath, { clock: () => new Date(`${TODAY}T10:00:00`) });
    const { space } = core1.createSpace({ name: "Home", template: "project" });

    const activeBoth = core1.createItem({
      spaceId: space.id,
      title: "Scheduled and Later",
      scheduledFor: TODAY,
      meta: { keepMe: true },
    });
    const archivedBoth = core1.createItem({
      spaceId: space.id,
      title: "Archived both",
      scheduledFor: TOMORROW,
    });
    core1.updateItem(archivedBoth.id, { archivedAt: `${TODAY}T09:00:00.000Z` });
    const trashedBoth = core1.createItem({
      spaceId: space.id,
      title: "Trashed both",
      scheduledFor: NEXT_WEEK,
    });
    core1.deleteItem(trashedBoth.id);

    const onlyLater = core1.createItem({
      spaceId: space.id,
      title: "Genuine Later",
      waitingOn: "date",
    });
    const withOther = core1.createItem({
      spaceId: space.id,
      title: "Ask Mr. Kim on Monday",
      scheduledFor: TOMORROW,
      waitingOn: "other",
    });
    const withAgent = core1.createItem({
      spaceId: space.id,
      title: "Agent task on Monday",
      scheduledFor: TOMORROW,
      waitingOn: "agent",
    });
    const withMe = core1.createItem({
      spaceId: space.id,
      title: "Decide on Monday",
      scheduledFor: TOMORROW,
      waitingOn: "me",
    });
    core1.close();

    // Roll back core:20 and inject pre-upgrade rows with both scheduled_for and waiting_on='date'
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 20;");
      raw
        .prepare(
          "UPDATE items SET waiting_on = 'date', waiting_note = 'Snoozed', meta_json = ? WHERE id = ?",
        )
        .run(
          JSON.stringify({ keepMe: true, waitingSince: "2026-12-20T09:00:00.000Z" }),
          activeBoth.id,
        );
      raw
        .prepare("UPDATE items SET waiting_on = 'date', meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ waitingSince: "2026-12-20T09:00:00.000Z" }), archivedBoth.id);
      raw
        .prepare("UPDATE items SET waiting_on = 'date', meta_json = ? WHERE id = ?")
        .run(JSON.stringify({ waitingSince: "2026-12-20T09:00:00.000Z" }), trashedBoth.id);
    } finally {
      raw.close();
    }

    const core2 = new B4WorkCore(dbPath, {
      allowMigrate: true,
      backupBeforeMigrate: false,
      clock: () => new Date(`${TODAY}T10:05:00`),
    });
    try {
      // Active item keeps its day, leaves Later, clears waitingNote & waitingSince, keeps other meta keys
      const fixedActive = core2.getItem(activeBoth.id);
      expect(fixedActive?.scheduledFor).toBe(TODAY);
      expect(fixedActive?.waitingOn).toBeNull();
      expect(fixedActive?.waitingNote).toBeNull();
      expect(fixedActive?.meta).toEqual({ keepMe: true });

      // Archived item also cleaned
      const fixedArchived = core2.getItem(archivedBoth.id);
      expect(fixedArchived?.scheduledFor).toBe(TOMORROW);
      expect(fixedArchived?.waitingOn).toBeNull();
      expect(fixedArchived?.meta.waitingSince).toBeUndefined();

      // Trashed item cleaned and restores cleanly
      core2.restoreFromTrash({ entityType: "item", id: trashedBoth.id });
      const fixedTrashed = core2.getItem(trashedBoth.id);
      expect(fixedTrashed?.scheduledFor).toBe(NEXT_WEEK);
      expect(fixedTrashed?.waitingOn).toBeNull();
      expect(fixedTrashed?.meta.waitingSince).toBeUndefined();

      // Genuine Later item stays in Later
      expect(core2.getItem(onlyLater.id)).toMatchObject({
        scheduledFor: null,
        waitingOn: "date",
      });

      // Items waiting on someone else, an agent, or me keep both their day and waitingOn
      expect(core2.getItem(withOther.id)).toMatchObject({
        scheduledFor: TOMORROW,
        waitingOn: "other",
      });
      expect(core2.getItem(withAgent.id)).toMatchObject({
        scheduledFor: TOMORROW,
        waitingOn: "agent",
      });
      expect(core2.getItem(withMe.id)).toMatchObject({
        scheduledFor: TOMORROW,
        waitingOn: "me",
      });
    } finally {
      core2.close();
    }
  });
});
