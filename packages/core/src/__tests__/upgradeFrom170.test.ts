import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  B4WorkCore,
  buildWorkspaceJsonExport,
  listBackups,
  OLDER_SCHEMA_ERROR_MESSAGE,
  verifySqliteBackup,
} from "../index.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_SQL_PATH = resolve(__dirname, "../../../../tests/fixtures/release-1.7.0.sql");
const FIXTURE_SQL = readFileSync(FIXTURE_SQL_PATH, "utf8");

const tempDirs: string[] = [];

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function makeTempDir(prefix = "b4work-upgrade-170-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function load170FixtureDb(dir: string, filename = "state.sqlite"): string {
  const dbPath = join(dir, filename);
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(FIXTURE_SQL);
  } finally {
    raw.close();
  }
  return dbPath;
}

function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Upgrading from the real v1.7.0 release fixture (#141, #143, #154)", () => {
  it("refuses opening without allowMigrate, creates a verified pre-upgrade backup, upgrades cleanly, and preserves all workspace data (#141)", () => {
    const dir = makeTempDir();
    const dbPath = load170FixtureDb(dir);

    // Precondition: fixture holds the exact 19 v1.7.0 migrations and genuine >8-char legacy keys
    const beforeDb = new DatabaseSync(dbPath, { readOnly: true });
    const migrationsBefore = (
      beforeDb.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as { cnt: number }
    ).cnt;
    const longKeysBefore = (
      beforeDb.prepare("SELECT COUNT(*) AS cnt FROM items WHERE LENGTH(position) > 8").get() as {
        cnt: number;
      }
    ).cnt;
    beforeDb.close();
    expect(migrationsBefore).toBe(19);
    expect(longKeysBefore).toBeGreaterThan(20);

    // Default open (allowMigrate: false) refuses without touching a single byte or creating backups
    const hashBefore = sha256(dbPath);
    expect(() => new B4WorkCore(dbPath)).toThrow(OLDER_SCHEMA_ERROR_MESSAGE);
    expect(sha256(dbPath)).toBe(hashBefore);
    expect(listBackups(dbPath)).toEqual([]);

    // Opening with allowMigrate: true backs up first and upgrades cleanly in a transaction
    const clock = () => new Date(2026, 11, 26, 10, 15, 0);
    const core = new B4WorkCore(dbPath, { allowMigrate: true, clock });
    try {
      const backupPath = must(core.conn.preUpgradeBackupPath, "preUpgradeBackupPath");
      expect(verifySqliteBackup(backupPath).ok).toBe(true);
      const backupRaw = new DatabaseSync(backupPath, { readOnly: true });
      const backupMigs = (
        backupRaw.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as { cnt: number }
      ).cnt;
      backupRaw.close();
      expect(backupMigs).toBe(19);

      const liveMigs = (
        core.conn.db.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as {
          cnt: number;
        }
      ).cnt;
      expect(liveMigs).toBe(43);
      // Verify core:33 enforced strict Space root (zero null space_id or list_id)
      expect(
        (
          core.conn.db
            .prepare("SELECT COUNT(*) AS cnt FROM items WHERE space_id IS NULL OR list_id IS NULL")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
      expect(
        (
          core.conn.db
            .prepare("SELECT COUNT(*) AS cnt FROM pages WHERE space_id IS NULL")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
      expect(
        (
          core.conn.db
            .prepare("SELECT COUNT(*) AS cnt FROM habits WHERE space_id IS NULL")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
      // Verify core:31 + core:32 migrated to pure Space -> Lists and attached all Space items cleanly
      expect(
        core.conn.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lists'")
          .get(),
      ).toBeTruthy();
      expect(
        core.conn.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'")
          .get(),
      ).toBeUndefined();
      expect(
        (core.conn.db.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>).some(
          (col) => col.name === "list_id",
        ),
      ).toBe(true);
      expect(
        (
          core.conn.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM items WHERE space_id IS NOT NULL AND list_id IS NULL AND deleted_at IS NULL",
            )
            .get() as { cnt: number }
        ).cnt,
      ).toBe(0);
      // Verify core:30 created idx_items_updated_id cleanly
      expect(
        core.conn.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_items_updated_id'",
          )
          .get(),
      ).toBeTruthy();
      // Verify core:26 backfilled archived_at and sequential Space positions cleanly
      const upgradedSpaces = core.listSpaces();
      expect(upgradedSpaces.every((s) => s.archivedAt === null)).toBe(true);
      expect(upgradedSpaces.map((s) => s.position)).toEqual(upgradedSpaces.map((_, idx) => idx));

      // Verify core:21 rebuilt item_comments cleanly (preserving foreign keys, rows, edited_at,
      // and allowing the new 'approved' kind) and created agent_item_reads.
      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
      expect(
        core.conn.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_item_reads'",
          )
          .get(),
      ).toBeTruthy();
      // Verify core:22 and core:27 added target_history_json, breaks, order positions, and daily targets cleanly
      const upgradedHabits = core.listHabits({ dateKey: "2026-12-26" });
      expect(
        upgradedHabits.every(
          (h) =>
            Array.isArray(h.habit.targetHistory) &&
            h.habit.targetHistory.length === 0 &&
            Array.isArray(h.habit.breaks) &&
            h.habit.breaks.length === 0 &&
            h.habit.position.length > 0 &&
            h.habit.dailyTarget === null &&
            h.habit.unit === "",
        ),
      ).toBe(true);
      expect(new Set(upgradedHabits.map((h) => h.habit.position)).size).toBe(upgradedHabits.length);

      // Core reads and full workspace JSON export succeed with all realistic v1.7.0 data intact
      const bootstrap = core.getBootstrap({ dateKey: "2026-12-26" });
      expect(bootstrap.spaces.map((s) => s.space.name)).toEqual(
        expect.arrayContaining(["Home", "Shop", "Chores", "Old list"]),
      );
      expect(bootstrap.pins.length).toBeGreaterThanOrEqual(2);
      expect((bootstrap.smartViews ?? []).map((v) => v.name)).toContain("Home Errands");

      const exported = buildWorkspaceJsonExport(core);
      expect(exported.spaces.length).toBe(6);
      expect(exported.items.length).toBe(248);
      expect(exported.pages.length).toBe(3);
      expect(exported.pageRevisions).toBeUndefined();
      expect(exported.events).toBeUndefined();
      expect(exported.habits.length).toBe(3);
      expect(exported.cycles.length).toBe(2);
      expect(exported.labels.length).toBe(4);
      expect(exported.focusSessions.length).toBe(1);
      expect(exported.itemComments.length).toBe(3);
      expect(exported.itemComments.every((c) => c.editedAt === null)).toBe(true);
      expect(exported.proposals.length).toBe(2);
      expect(exported.standingOrders.length).toBe(1);
      expect(exported.smartViews.length).toBe(1);

      const exportedWithHistory = buildWorkspaceJsonExport(core, { includeHistory: true });
      expect(exportedWithHistory.pageRevisions?.length).toBe(5);

      // FTS5 search still finds items, pages, and comments after reloading SQL dump + upgrading
      expect(core.search("ferns").some((r) => r.entityType === "item")).toBe(true);
      expect(core.search("renovation").some((r) => r.entityType === "page")).toBe(true);
      expect(
        core
          .search("satin")
          .some((r) => r.entityType === "item" && r.title === "Compare paint brands"),
      ).toBe(true);
    } finally {
      core.close();
    }

    // Reopening after upgrade works with default allowMigrate: false and creates no second backup
    const reopened = new B4WorkCore(dbPath);
    try {
      expect(reopened.conn.preUpgradeBackupPath).toBeNull();
      expect(
        listBackups(dbPath).filter((b) => b.filename.startsWith("b4work-before-upgrade-")),
      ).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

  it("compacts active and deleted long keys, restores Trash items between original neighbors, and allows Undo across compacted positions (#143)", () => {
    const dir = makeTempDir();
    const dbPath = load170FixtureDb(dir);

    const core = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      // Every item (active AND soft-deleted in Trash!) now has a short <=8-char key
      const remainingLong = (
        core.conn.db
          .prepare("SELECT COUNT(*) AS cnt FROM items WHERE LENGTH(position) > 8")
          .get() as { cnt: number }
      ).cnt;
      expect(remainingLong).toBe(0);

      const chores = must(
        core.listSpaces().find((s) => s.name === "Chores"),
        "Chores space",
      );
      const oldList = must(
        core.listSpaces().find((s) => s.name === "Old list"),
        "Old list space",
      );
      const choresTodo = must(
        core.listStatuses(chores.id).find((s) => s.group === "todo"),
        "Chores Todo status",
      );
      const choresDone = must(
        core.listStatuses(chores.id).find((s) => s.group === "done"),
        "Chores Done status",
      );
      const oldListTodo = must(
        core.listStatuses(oldList.id).find((s) => s.group === "todo"),
        "Old list Todo status",
      );

      // 1) Restoring Task 068 from Trash puts it strictly between Task 067 and Task 069 with a short key
      const trashItems = core.listTrash({ entityType: "item" });
      const deleted68 = must(
        trashItems.find((t) => t.title === "Task 068"),
        "Trashed Task 068",
      );
      const deleted72 = must(
        trashItems.find((t) => t.title === "Task 072"),
        "Trashed Task 072",
      );

      core.restoreFromTrash({ entityType: "item", id: deleted68.id });
      const todoAfterRestore = core.listItems({
        spaceId: chores.id,
        statusId: choresTodo.id,
        limit: 200,
      });
      const titlesAfterRestore = todoAfterRestore.map((i) => i.title);
      const idx67 = titlesAfterRestore.indexOf("Task 067");
      const idx68 = titlesAfterRestore.indexOf("Task 068");
      const idx69 = titlesAfterRestore.indexOf("Task 069");
      expect(idx67).toBeGreaterThan(-1);
      expect(idx68).toBe(idx67 + 1);
      expect(idx69).toBe(idx68 + 1);
      expect(must(core.getItem(deleted68.id), "Task 068").position.length).toBeLessThanOrEqual(8);

      // 2) Undoing deletion of Task 072 via History puts it strictly between Task 071 and Task 073 with a short key
      const delete72Event = must(
        core
          .listEvents({ limit: 100 })
          .find((e) => e.action === "item.deleted" && e.entityId === deleted72.id),
        "Task 072 delete event",
      );
      core.undoEvent(delete72Event.id);
      const todoAfterUndoDel = core.listItems({
        spaceId: chores.id,
        statusId: choresTodo.id,
        limit: 200,
      });
      const titlesAfterUndoDel = todoAfterUndoDel.map((i) => i.title);
      const idx71 = titlesAfterUndoDel.indexOf("Task 071");
      const idx72 = titlesAfterUndoDel.indexOf("Task 072");
      const idx73 = titlesAfterUndoDel.indexOf("Task 073");
      expect(idx71).toBeGreaterThan(-1);
      expect(idx72).toBe(idx71 + 1);
      expect(idx73).toBe(idx72 + 1);
      expect(must(core.getItem(deleted72.id), "Task 072").position.length).toBeLessThanOrEqual(8);

      // 3) Undoing finishing Chore 075 via History succeeds (NOT blocked by compacted position!)
      //    and places it cleanly at the end of Chores Todo with a short key
      const chore75 = must(
        core
          .listItems({ spaceId: chores.id, statusId: choresDone.id, limit: 200 })
          .find((i) => i.title === "Chore 075"),
        "Chore 075",
      );
      const finishChore75Event = must(
        core
          .listEvents({ limit: 50 })
          .find((e) => e.action === "item.updated" && e.entityId === chore75.id),
        "Chore 075 finish event",
      );

      const undoneChore75 = core.undoEvent(finishChore75Event.id);
      const chore75Back = must(core.getItem(chore75.id), "Chore 075 after undo");
      expect(chore75Back.statusId).toBe(choresTodo.id);
      expect(chore75Back.completedAt).toBeNull();
      expect(chore75Back.position.length).toBeLessThanOrEqual(8);
      const choresTodoEnd = core.listItems({
        spaceId: chores.id,
        statusId: choresTodo.id,
        limit: 200,
      });
      expect(choresTodoEnd.at(-1)?.id).toBe(chore75.id);

      // Redoing Chore 075 back to Done also succeeds cleanly
      core.undoEvent(undoneChore75.id);
      expect(core.getItem(chore75.id)?.statusId).toBe(choresDone.id);

      // 4) Undoing finishing List item 070 (from 75-item compacted Todo to 1-item uncompacted Done)
      //    succeeds and places it at the END of Old list Todo with a short key (NOT place 32 with >8-char key!)
      const listItem70 = must(
        core
          .listItems({ spaceId: oldList.id, limit: 200 })
          .find((i) => i.title === "List item 070"),
        "List item 070",
      );
      const finishList70Event = must(
        core
          .listEvents({ limit: 100 })
          .find((e) => e.action === "item.updated" && e.entityId === listItem70.id),
        "List item 070 finish event",
      );

      core.undoEvent(finishList70Event.id);
      const list70Back = must(core.getItem(listItem70.id), "List item 070 after undo");
      expect(list70Back.statusId).toBe(oldListTodo.id);
      expect(list70Back.completedAt).toBeNull();
      expect(list70Back.position.length).toBeLessThanOrEqual(8);
      const oldListTodoItems = core.listItems({
        spaceId: oldList.id,
        statusId: oldListTodo.id,
        limit: 200,
      });
      expect(oldListTodoItems.at(-1)?.id).toBe(listItem70.id);
    } finally {
      core.close();
    }
  });

  it("aligns parent-moved subtasks, keeps intentionally moved subtasks detached, logs a History batch, and supports ⌘Z cleanly across the upgrade boundary (#154 & #143)", () => {
    const dir = makeTempDir();
    const dbPath = load170FixtureDb(dir);

    const core = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      const home = must(
        core.listSpaces().find((s) => s.name === "Home"),
        "Home space",
      );
      const shop = must(
        core.listSpaces().find((s) => s.name === "Shop"),
        "Shop space",
      );
      const chores = must(
        core.listSpaces().find((s) => s.name === "Chores"),
        "Chores space",
      );
      const shopTodo = must(
        core.listStatuses(shop.id).find((s) => s.group === "todo"),
        "Shop Todo",
      );
      const shopDone = must(
        core.listStatuses(shop.id).find((s) => s.group === "done"),
        "Shop Done",
      );
      const shopCanceled = must(
        core.listStatuses(shop.id).find((s) => s.group === "canceled"),
        "Shop Canceled",
      );
      const homeTodo = must(
        core.listStatuses(home.id).find((s) => s.group === "todo"),
        "Home Todo",
      );
      const homeDone = must(
        core.listStatuses(home.id).find((s) => s.group === "done"),
        "Home Done",
      );
      const homeCanceled = must(
        core.listStatuses(home.id).find((s) => s.group === "canceled"),
        "Home Canceled",
      );
      const choresTodo = must(
        core.listStatuses(chores.id).find((s) => s.group === "todo"),
        "Chores Todo",
      );
      const errandLabel = must(
        core.listLabels({ includeGlobal: true }).find((l) => l.name === "errand"),
        "errand label",
      );
      const partyLabel = must(
        core.listLabels({ spaceId: home.id }).find((l) => l.name === "party"),
        "party label",
      );
      const winterCycle = must(
        core.listCycles({ spaceId: home.id }).find((c) => c.name === "Winter Week"),
        "Winter Week cycle",
      );

      const byTitle = (title: string) =>
        must(
          core.listItems({ limit: 500, includeArchived: true }).find((i) => i.title === title),
          `item "${title}"`,
        );

      const planParty = byTitle("Plan the party");
      const invitations = byTitle("Write the invitations");
      const bookBand = byTitle("Book the band");
      const rentTent = byTitle("Rent a tent");
      const sortCellar = byTitle("Sort the cellar");
      const labelBoxes = byTitle("Label the boxes");
      const paintFence = byTitle("Paint the fence");
      const buyPaint = byTitle("Buy the paint");
      const chore75 = byTitle("Chore 075");

      // Case 1: Plan the party's 3 subtasks followed it to Shop with mapped statuses;
      // Space-local label ("party") and cycle ("Winter Week") cleared while global label ("errand") stays.
      expect(invitations.parentId).toBe(planParty.id);
      expect(invitations.spaceId).toBe(shop.id);
      expect(invitations.statusId).toBe(shopTodo.id);
      expect(invitations.labelIds).toEqual([errandLabel.id]);
      expect(invitations.cycleId).toBeNull();

      expect(bookBand.parentId).toBe(planParty.id);
      expect(bookBand.spaceId).toBe(shop.id);
      expect(bookBand.statusId).toBe(shopDone.id);
      expect(bookBand.completedAt).not.toBeNull();

      expect(rentTent.parentId).toBe(planParty.id);
      expect(rentTent.spaceId).toBe(shop.id);
      expect(rentTent.statusId).toBe(shopCanceled.id);

      // Case 2: Sort the cellar's subtask moved with it into Personal Space
      expect(labelBoxes.parentId).toBe(sortCellar.id);
      expect(labelBoxes.spaceId).toBe(sortCellar.spaceId);
      expect(labelBoxes.spaceId).toBeTruthy();

      // Case 3: Buy the paint (moved intentionally to Shop in 1.7.0) STAYS in Shop with parentId: null!
      expect(paintFence.spaceId).toBe(home.id);
      expect(buyPaint.spaceId).toBe(shop.id);
      expect(buyPaint.parentId).toBeNull();

      // History shows one upgrade batch under system/upgrade, and item timeline explains dropped label & cycle
      const batches = core.listBatches({ limit: 10 });
      const upgradeBatch = must(
        batches.find((b) => b.actorType === "system" && b.actorId === "upgrade"),
        "upgrade batch",
      );
      expect(upgradeBatch.eventCount).toBe(5);
      expect(upgradeBatch.summary).toBe(
        "Moved 4 subtasks to the Space of their parent and detached 1",
      );
      const historyTop = core.listHistory({ limit: 10 });
      expect(
        historyTop.filter((h) => h.actorType === "system" && h.actorId === "upgrade"),
      ).toHaveLength(5);
      const invTimeline = core.getItemTimeline(invitations.id);
      expect(
        invTimeline.entries.some(
          (e) =>
            e.entryType === "event" &&
            e.actorType === "system" &&
            e.changes.some((c) => c.field === "labelIds") &&
            e.changes.some((c) => c.field === "cycleId"),
        ),
      ).toBe(true);

      // Repeated ⌘Z (undoLatestUserAction) crosses the upgrade boundary cleanly without getting stuck!
      // 1st ⌘Z: undoes the upgrade batch atomically (bringing back label, cycle, Home statuses, and parent link)
      const u1 = core.undoLatestUserAction();
      expect(u1?.kind).toBe("batch");
      expect(u1?.summary).toBe("Moved 4 subtasks to the Space of their parent and detached 1");
      expect(core.getItem(invitations.id)?.spaceId).toBe(home.id);
      expect(core.getItem(invitations.id)?.labelIds.sort()).toEqual(
        [errandLabel.id, partyLabel.id].sort(),
      );
      expect(core.getItem(invitations.id)?.cycleId).toBe(winterCycle.id);
      expect(core.getItem(bookBand.id)?.statusId).toBe(homeDone.id);
      expect(core.getItem(rentTent.id)?.statusId).toBe(homeCanceled.id);
      expect(core.getItem(labelBoxes.id)?.spaceId).toBe(home.id);
      expect(core.getItem(buyPaint.id)?.parentId).toBe(paintFence.id);

      // 2nd ⌘Z: undoes finishing Chore 075 across core:12 key compaction (NO "position" conflict!)
      const u2 = core.undoLatestUserAction();
      expect(u2?.summary).toContain("Chore 075");
      expect(core.getItem(chore75.id)?.statusId).toBe(choresTodo.id);
      expect(core.getItem(chore75.id)?.position.length ?? 99).toBeLessThanOrEqual(8);

      // 3rd ⌘Z: undoes moving Buy the paint to Shop
      const u3 = core.undoLatestUserAction();
      expect(u3?.summary).toContain("Buy the paint");
      expect(core.getItem(buyPaint.id)?.spaceId).toBe(home.id);

      // 4th ⌘Z: undoes moving Sort the cellar to No Space (reunited with Label the boxes in Home!)
      const u4 = core.undoLatestUserAction();
      expect(u4?.summary).toContain("Sort the cellar");
      expect(core.getItem(sortCellar.id)?.spaceId).toBe(home.id);
      expect(core.getItem(labelBoxes.id)?.spaceId).toBe(home.id);

      // 5th ⌘Z: undoes moving Plan the party to Shop (reunited with all 3 subtasks in Home!)
      const u5 = core.undoLatestUserAction();
      expect(u5?.summary).toContain("Plan the party");
      expect(core.getItem(planParty.id)?.spaceId).toBe(home.id);

      // 6th & 7th ⌘Z: undoes Rent a tent (Canceled -> Todo) & Book the band (Done -> Todo) without conflict!
      const u6 = core.undoLatestUserAction();
      expect(u6?.summary).toContain("Rent a tent");
      expect(core.getItem(rentTent.id)?.statusId).toBe(homeTodo.id);

      const u7 = core.undoLatestUserAction();
      expect(u7?.summary).toContain("Book the band");
      expect(core.getItem(bookBand.id)?.statusId).toBe(homeTodo.id);
      expect(core.getItem(bookBand.id)?.completedAt).toBeNull();

      // Redo replays cleanly all the way back through the upgrade batch
      for (let i = 0; i < 7; i += 1) {
        expect(core.redoLatestUserAction()).not.toBeNull();
      }
      expect(core.getItem(invitations.id)?.spaceId).toBe(shop.id);
      expect(core.getItem(buyPaint.id)?.spaceId).toBe(shop.id);
      expect(core.getItem(buyPaint.id)?.parentId).toBeNull();
      expect(core.getItem(chore75.id)?.completedAt).not.toBeNull();
    } finally {
      core.close();
    }
  });
});
