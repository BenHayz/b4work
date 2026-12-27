import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateOrderKeyBetween } from "@b4work/contracts/order";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Item order keys at scale and legacy compaction", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps keys short across 1,000 items in one status and supports moving to the end of 400", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const created = core.createSpace({ name: "Orders", template: "project" });
      const todo = created.statuses.find((s) => s.group === "todo");
      const done = created.statuses.find((s) => s.group === "done");
      if (!todo || !done) throw new Error("Missing starter statuses");

      const ids: string[] = [];
      let prevPos = "";
      for (let i = 0; i < 1000; i += 1) {
        const item = core.createItem({
          spaceId: created.space.id,
          statusId: todo.id,
          title: `Task ${i + 1}`,
        });
        if (prevPos) {
          expect(item.position > prevPos).toBe(true);
        }
        prevPos = item.position;
        ids.push(item.id);
      }

      // 1,000 items stay at 3 characters (b00..bzz holds 3,844 keys after aV..az)
      expect(prevPos.length).toBeLessThanOrEqual(3);

      // Move 400 items into Done one by one, then reorder another card to the end of Done
      for (let i = 0; i < 400; i += 1) {
        core.updateItem(ids[i] as string, { statusId: done.id });
      }
      const lastDone = core.getItem(ids[399] as string);
      expect(lastDone?.position.length).toBeLessThanOrEqual(3);

      const tailPos = generateOrderKeyBetween(lastDone?.position ?? null, null);
      const moved = core.reorderItems({
        spaceId: created.space.id,
        moves: [{ id: ids[400] as string, statusId: done.id, position: tailPos }],
      });
      expect(moved[0]?.statusId).toBe(done.id);
      expect(moved[0]?.position).toBe(tailPos);
      expect(tailPos > (lastDone?.position ?? "")).toBe(true);
      expect(tailPos.length).toBeLessThanOrEqual(3);
    } finally {
      core.close();
    }
  });

  it("compacts legacy long order keys on startup via migration core:12 while preserving order", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-order-mig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.sqlite");

    const core1 = new B4WorkCore(dbPath);
    const created = core1.createSpace({ name: "Legacy Space", template: "project" });
    const todo = created.statuses.find((s) => s.group === "todo");
    const inProgress = created.statuses.find((s) => s.group === "in_progress");
    const done = created.statuses.find((s) => s.group === "done");
    if (!todo || !inProgress || !done) throw new Error("Missing starter statuses");

    // Populate a column with 400 items (including archived ones), a small 10-item column with
    // bloated 70-char keys (like 4 months of turnover), and an untouched short column.
    const doneIds: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      const item = core1.createItem({
        spaceId: created.space.id,
        statusId: done.id,
        title: `Done ${i + 1}`,
      });
      if (i === 399) {
        core1.updateItem(item.id, { archivedAt: new Date().toISOString() });
      }
      doneIds.push(item.id);
    }

    const todoIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const item = core1.createItem({
        spaceId: created.space.id,
        statusId: todo.id,
        title: `Todo ${i + 1}`,
      });
      todoIds.push(item.id);
    }

    const shortItem = core1.createItem({
      spaceId: created.space.id,
      statusId: inProgress.id,
      title: "Untouched short",
      position: "aW",
    });
    core1.close();

    // Simulate a pre-core:12 database with old linear 68-75 char keys
    const raw = new DatabaseSync(dbPath);
    raw.prepare("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 12").run();
    const setPos = raw.prepare("UPDATE items SET position = ? WHERE id = ?");
    for (let i = 0; i < doneIds.length; i += 1) {
      const legacyKey = `a${"z".repeat(Math.floor(i / 5) + 1)}${String.fromCharCode(65 + (i % 5))}`;
      setPos.run(legacyKey, doneIds[i] as string);
    }
    for (let i = 0; i < todoIds.length; i += 1) {
      const legacyKey = `a${"z".repeat(68 + Math.floor(i / 5))}${String.fromCharCode(65 + (i % 5))}`;
      setPos.run(legacyKey, todoIds[i] as string);
    }
    raw.close();

    // Reopen B4WorkCore with allowMigrate -> core:12 runs once and compacts bloated columns in exact order
    const core2 = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      const compactedDone = doneIds.map((id) => core2.getItem(id));
      for (let i = 0; i < compactedDone.length; i += 1) {
        const pos = compactedDone[i]?.position ?? "";
        expect(pos.length).toBeLessThanOrEqual(3);
        if (i > 0) {
          expect(pos > (compactedDone[i - 1]?.position ?? "")).toBe(true);
        }
      }

      const compactedTodo = todoIds.map((id) => core2.getItem(id));
      for (let i = 0; i < compactedTodo.length; i += 1) {
        const pos = compactedTodo[i]?.position ?? "";
        expect(pos.length).toBeLessThanOrEqual(2);
        if (i > 0) {
          expect(pos > (compactedTodo[i - 1]?.position ?? "")).toBe(true);
        }
      }

      // Untouched short column keeps its original key intact
      expect(core2.getItem(shortItem.id)?.position).toBe("aW");

      // Reordering between compacted cards and appending to the 400-item column works cleanly
      const firstTodo = compactedTodo[0];
      const secondTodo = compactedTodo[1];
      const thirdTodo = compactedTodo[2];
      if (!firstTodo || !secondTodo || !thirdTodo) throw new Error("Missing todo items");
      const midPos = generateOrderKeyBetween(secondTodo.position, thirdTodo.position);
      const moved = core2.reorderItems({
        spaceId: created.space.id,
        moves: [{ id: firstTodo.id, statusId: todo.id, position: midPos }],
      });
      expect(moved[0]?.position).toBe(midPos);
      expect(midPos > secondTodo.position && midPos < thirdTodo.position).toBe(true);
    } finally {
      core2.close();
    }
  });

  it("compacts soft-deleted items with active neighbors in core:12 and tidies up leftover >8-char keys in core:15", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-order-del-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.sqlite");

    const core1 = new B4WorkCore(dbPath);
    const created = core1.createSpace({ name: "Cleanup Space", template: "project" });
    const todo = created.statuses.find((s) => s.group === "todo");
    if (!todo) throw new Error("Missing todo status");
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      ids.push(
        core1.createItem({ spaceId: created.space.id, statusId: todo.id, title: `Item ${i + 1}` })
          .id,
      );
    }
    const item4Id = ids[3];
    const item9Id = ids[8];
    if (!item4Id || !item9Id) throw new Error("Missing created item IDs");
    // Soft-delete Item 4 (index 3) and Item 9 (index 8)
    core1.deleteItem(item4Id);
    core1.deleteItem(item9Id);
    core1.close();

    // Case A: simulate pre-core:12 DB where all 12 items (including deleted ones) have >8-char legacy keys
    const raw1 = new DatabaseSync(dbPath);
    raw1.prepare("DELETE FROM schema_migrations WHERE namespace = 'core' AND id IN (12, 15)").run();
    const setPos = raw1.prepare("UPDATE items SET position = ? WHERE id = ?");
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (!id) continue;
      const legacyKey = `a${"z".repeat(12 + Math.floor(i / 4))}${String.fromCharCode(65 + (i % 4))}`;
      setPos.run(legacyKey, id);
    }
    raw1.close();

    const core2 = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      // Restoring Item 4 puts it strictly between Item 3 and Item 5 with a short key
      core2.restoreFromTrash({ entityType: "item", id: item4Id });
      const ordered = core2
        .listItems({ spaceId: created.space.id, statusId: todo.id })
        .map((i) => i.title);
      expect(ordered.indexOf("Item 4")).toBe(ordered.indexOf("Item 3") + 1);
      expect(ordered.indexOf("Item 5")).toBe(ordered.indexOf("Item 4") + 1);
      expect(core2.getItem(item4Id)?.position.length ?? 99).toBeLessThanOrEqual(8);
    } finally {
      core2.close();
    }

    // Case B: simulate a DB that ran an older core:12 (leaving deleted Item 9 with a >8-char key)
    // and now runs core:15 -> tidies up the long key in place
    const raw2 = new DatabaseSync(dbPath);
    raw2.prepare("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 15").run();
    raw2.prepare("UPDATE items SET position = ? WHERE id = ?").run("azzzzzzzzzzzzzzV", item9Id);
    raw2.close();

    const core3 = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      const leftoverLong = (
        core3.conn.db
          .prepare("SELECT COUNT(*) AS cnt FROM items WHERE LENGTH(position) > 8")
          .get() as { cnt: number }
      ).cnt;
      expect(leftoverLong).toBe(0);
      core3.restoreFromTrash({ entityType: "item", id: item9Id });
      expect(core3.getItem(item9Id)?.position.length ?? 99).toBeLessThanOrEqual(8);
    } finally {
      core3.close();
    }
  });

  it("allows Undo when only position changed since, heals stale/long keys on Undo and Trash restore, and still blocks non-position conflicts", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const created = core.createSpace({ name: "Board", template: "project" });
      const todo = created.statuses.find((s) => s.group === "todo");
      const done = created.statuses.find((s) => s.group === "done");
      if (!todo || !done) throw new Error("Missing starter statuses");

      const a = core.createItem({ spaceId: created.space.id, statusId: todo.id, title: "Task A" });
      const b = core.createItem({ spaceId: created.space.id, statusId: todo.id, title: "Task B" });
      const c = core.createItem({ spaceId: created.space.id, statusId: done.id, title: "Done C" });

      // Move Task A to Done, then drag Task A to a new position in Done (changing only position!)
      core.updateItem(a.id, { statusId: done.id });
      const moveEvent = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "item.updated" && e.entityId === a.id);
      if (!moveEvent) throw new Error("Missing move event");
      const movedPos = generateOrderKeyBetween(null, c.position);
      core.reorderItems({
        spaceId: created.space.id,
        moves: [{ id: a.id, statusId: done.id, position: movedPos }],
      });

      // Undoing the status move succeeds despite position changing since, placing Task A at the end of Todo!
      core.undoEvent(moveEvent.id);
      const aBack = core.getItem(a.id);
      if (!aBack) throw new Error("Missing Task A");
      expect(aBack.statusId).toBe(todo.id);
      expect(aBack.completedAt).toBeNull();
      expect(aBack.position > b.position).toBe(true);
      expect(aBack.position.length).toBeLessThanOrEqual(8);

      // A later non-position change (renaming Task B after moving it) STILL triggers a conflict on Undo
      core.updateItem(b.id, { statusId: done.id });
      const moveBEvent = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "item.updated" && e.entityId === b.id);
      if (!moveBEvent) throw new Error("Missing moveB event");
      core.updateItem(b.id, { title: "Task B renamed" });
      core.updateItem(b.id, { statusId: todo.id });
      expect(() => core.undoEvent(moveBEvent.id)).toThrow(/was changed again later/i);

      // Restoring a soft-deleted item whose saved key is >8 chars heals it cleanly to a short key at the end
      const doomed = core.createItem({
        spaceId: created.space.id,
        statusId: todo.id,
        title: "Stale key in trash",
      });
      core.deleteItem(doomed.id);
      core.conn.db
        .prepare("UPDATE items SET position = ? WHERE id = ?")
        .run("azzzzzzzzzzzzzzzzzV", doomed.id);
      core.restoreFromTrash({ entityType: "item", id: doomed.id });
      const healed = core.getItem(doomed.id);
      expect(healed?.position.length ?? 99).toBeLessThanOrEqual(8);
    } finally {
      core.close();
    }
  });
});
