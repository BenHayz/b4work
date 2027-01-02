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
const FIXTURE_SQL_PATH = resolve(__dirname, "../../../../tests/fixtures/release-1.8.0.sql");
const FIXTURE_SQL = readFileSync(FIXTURE_SQL_PATH, "utf8");

const tempDirs: string[] = [];

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function makeTempDir(prefix = "b4work-upgrade-180-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function load180FixtureDb(dir: string, filename = "state.sqlite"): string {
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
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Opening and upgrading from the real v1.8.0 release fixture", () => {
  it("loads cleanly with all 30 v1.8.0 migrations, foreign keys intact, and every workspace primitive preserved", () => {
    const dir = makeTempDir();
    const dbPath = load180FixtureDb(dir);

    const beforeDb = new DatabaseSync(dbPath, { readOnly: true });
    const migrationsBefore = (
      beforeDb.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as { cnt: number }
    ).cnt;
    beforeDb.close();
    expect(migrationsBefore).toBe(30);

    // Opening on v1.8.0 (or later with allowMigrate: true) preserves all data and integrity
    const core = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      const liveMigs = (
        core.conn.db.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as {
          cnt: number;
        }
      ).cnt;
      expect(liveMigs).toBe(44);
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

      const bootstrap = core.getBootstrap({ dateKey: "2026-12-28" });
      expect(bootstrap.spaces.map((s) => s.space.name)).toEqual(
        expect.arrayContaining(["House", "Shop", "Morning Routine"]),
      );
      // core:26 backfills archived_at = null and sequential positions matching created_at order
      expect(bootstrap.spaces.every((s) => s.space.archivedAt === null)).toBe(true);
      expect(bootstrap.spaces.map((s) => s.space.position)).toEqual(
        bootstrap.spaces.map((_, idx) => idx),
      );
      expect(bootstrap.pins.length).toBe(3);
      expect((bootstrap.smartViews ?? []).map((v) => v.name)).toContain("House Errands");
      expect(core.getDailyCapacityMinutes()).toBe(360);

      // Archived completed items stay counted in cycle progress & parent subtask progress
      const shop = must(
        core.listSpaces().find((s) => s.name === "Shop"),
        "Shop space",
      );
      const winterCycle = must(
        core.listCyclesWithProgress(shop.id).find((c) => c.cycle.name === "Winter Refresh"),
        "Winter Refresh cycle",
      );
      expect(winterCycle.completedItems).toBeGreaterThanOrEqual(1);
      expect(winterCycle.totalItems).toBeGreaterThanOrEqual(3);

      const paintCounter = must(
        core
          .listItems({ spaceId: shop.id, limit: 100 })
          .find((i) => i.title === "Paint the front counter"),
        "Paint the front counter",
      );
      const subCounts = core.getSubtaskCounts([paintCounter.id])[paintCounter.id];
      expect(must(subCounts, "paintCounter subtask counts").completed).toBe(2);
      expect(must(subCounts, "paintCounter subtask counts").total).toBe(4);

      // Habit weekly target history (core:22) and core:27 columns (position, breaks, dailyTarget, unit)
      const upgradedHabits = core.listHabits({ dateKey: "2026-12-28" });
      expect(new Set(upgradedHabits.map((h) => h.habit.position)).size).toBe(upgradedHabits.length);
      expect(
        upgradedHabits.every(
          (h) =>
            h.habit.position.length > 0 &&
            h.habit.breaks.length === 0 &&
            h.habit.dailyTarget === null &&
            h.habit.unit === "",
        ),
      ).toBe(true);
      const walkHabit = must(
        upgradedHabits.find((h) => h.habit.title === "Morning walk"),
        "Morning walk habit",
      );
      expect(walkHabit.habit.targetPerWeek).toBe(5);
      expect(walkHabit.habit.targetHistory.length).toBeGreaterThanOrEqual(1);
      expect(walkHabit.weeksInARow).toBeGreaterThanOrEqual(2);

      // Multiple open agent questions (meta.openQuestions), edited comment (core:17), approved comment & reads (core:21)
      const multiQ = must(
        core
          .listItems({ spaceId: shop.id, limit: 100 })
          .find((i) => i.title === "Compare awning fabrics"),
        "Compare awning fabrics",
      );
      expect(multiQ.waitingOn).toBe("me");
      const openQ = (multiQ.meta as { openQuestions?: { items?: unknown[] } }).openQuestions;
      expect(Array.isArray(openQ?.items)).toBe(true);
      expect(openQ?.items?.length).toBe(2);

      const answered = must(
        core
          .listItems({ spaceId: shop.id, limit: 100 })
          .find((i) => i.title === "Draft storefront hours sign"),
        "Draft storefront hours sign",
      );
      const answeredComments = core.listItemComments(answered.id);
      expect(answeredComments.some((c) => c.editedAt !== null)).toBe(true);
      expect(
        (
          core.conn.db
            .prepare("SELECT COUNT(*) AS cnt FROM agent_item_reads WHERE item_id = ?")
            .get(answered.id) as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);

      const reviewed = must(
        core
          .listItems({ spaceId: shop.id, includeArchived: true, limit: 100 })
          .find((i) => i.title === "Audit window lighting wattage"),
        "Audit window lighting wattage",
      );
      expect(core.listItemComments(reviewed.id).some((c) => c.kind === "approved")).toBe(true);

      // Redacted event (core:16) and mirror_state (core:14) survived intact
      expect(
        (
          core.conn.db
            .prepare("SELECT COUNT(*) AS cnt FROM event_log WHERE redacted_at IS NOT NULL")
            .get() as { cnt: number }
        ).cnt,
      ).toBe(1);
      expect(
        (core.conn.db.prepare("SELECT COUNT(*) AS cnt FROM mirror_state").get() as { cnt: number })
          .cnt,
      ).toBeGreaterThan(0);

      // Trash preserves trashed Space, cycle, habit, item, and linked page (restoring keeps link)
      const trash = core.listTrash({});
      expect(trash.some((t) => t.entityType === "space" && t.title === "Old Workshop")).toBe(true);
      expect(trash.some((t) => t.entityType === "cycle" && t.title === "Canceled Trial")).toBe(
        true,
      );
      expect(trash.some((t) => t.entityType === "habit" && t.title === "Old cold plunge")).toBe(
        true,
      );
      const trashedPage = must(
        trash.find((t) => t.entityType === "page" && t.title === "Patio Heater Notes"),
        "Trashed Patio Heater Notes",
      );
      const trashedItem = must(
        trash.find((t) => t.entityType === "item" && t.title === "Compare patio heaters"),
        "Trashed Compare patio heaters",
      );
      core.restoreFromTrash({ entityType: "page", id: trashedPage.id });
      core.restoreFromTrash({ entityType: "item", id: trashedItem.id });
      expect(core.getPage(trashedPage.id)?.linkedItemId).toBe(trashedItem.id);

      // FTS5 search and JSON export succeed across items, pages, comments, and Unicode labels
      expect(core.search("satin").some((r) => r.entityType === "item")).toBe(true);
      expect(core.search("Harbor").some((r) => r.entityType === "page")).toBe(true);
      expect(core.search("Sunday").some((r) => r.entityType === "item")).toBe(true);

      const exported = buildWorkspaceJsonExport(core, { includeHistory: true });
      expect(exported.spaces.length).toBeGreaterThanOrEqual(4);
      expect(exported.items.length).toBeGreaterThanOrEqual(40);
      expect(exported.pages.length).toBeGreaterThanOrEqual(4);
      expect(exported.pageRevisions?.length).toBeGreaterThanOrEqual(6);
      expect(exported.habits.length).toBeGreaterThanOrEqual(3);
      expect(exported.focusSessions.length).toBe(2);
      expect(exported.proposals.length).toBe(2);
      expect(exported.standingOrders.length).toBe(1);
    } finally {
      core.close();
    }
  });

  it("refuses opening without allowMigrate when a pending migration exists and creates a verified pre-upgrade backup when upgrading", () => {
    const dir = makeTempDir();
    const dbPath = load180FixtureDb(dir);

    // v1.8.0 baseline (30 migrations) now has pending upgrades (core:23, today:2, agents:2, core:24, core:25, core:26, core:27)
    const hashBefore = sha256(dbPath);
    expect(() => new B4WorkCore(dbPath)).toThrow(OLDER_SCHEMA_ERROR_MESSAGE);
    expect(sha256(dbPath)).toBe(hashBefore);
    expect(listBackups(dbPath)).toEqual([]);

    const clock = () => new Date(2026, 11, 28, 13, 30, 0);
    const core = new B4WorkCore(dbPath, { allowMigrate: true, clock });
    try {
      const backupPath = must(core.conn.preUpgradeBackupPath, "preUpgradeBackupPath");
      expect(verifySqliteBackup(backupPath).ok).toBe(true);
      const backupRaw = new DatabaseSync(backupPath, { readOnly: true });
      const backupMigs = (
        backupRaw.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as { cnt: number }
      ).cnt;
      backupRaw.close();
      expect(backupMigs).toBe(30);

      const liveMigs = (
        core.conn.db.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as {
          cnt: number;
        }
      ).cnt;
      expect(liveMigs).toBe(44);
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
      const habits = core.listHabits({ dateKey: "2026-12-28", includeArchived: true });
      expect(habits.length).toBeGreaterThanOrEqual(2);
      expect(new Set(habits.map((h) => h.habit.position)).size).toBe(habits.length);
    } finally {
      core.close();
    }
  });

  it("migrates pre-upgrade seeded data cleanly across agents:2, today:2, core:24, and core:25", () => {
    const dir = makeTempDir();
    const dbPath = load180FixtureDb(dir);

    const shopSpaceId = "d557aab6-83b1-49f9-8cac-ac561e5580df";
    const shopTodoStatusId = "4951e05f-edce-431d-b981-fef7876a9fab";
    const shopDoneStatusId = "056f1463-81a0-402b-86b2-a8d6fcc4e108";
    const shopFocusItemId = "4059d7b1-3766-4b79-9300-4a6b1b310470";
    const shopSpringCycleId = "ad5a03fd-914e-4ab9-9b21-cf800d640b88";

    const droppedCommands = [
      "intake.capture",
      "intake.triage",
      "today.schedule_item",
      "today.rollover",
      "agents.ask_human",
      "agents.finish_work",
    ] as const;
    const survivingSeededCommands = [
      "items.update",
      "pages.create",
      "pages.update",
      "pages.upsert_daily_log",
    ] as const;

    const activeFocusId = "mig-focus-running-01";
    const activeParentId = "mig-parent-active-01";
    const trashedParentId = "mig-parent-trashed-01";
    const completedCycleId = "mig-cycle-completed-01";
    const finishingCycleId = "mig-cycle-finishing-01";

    // Seed pre-upgrade rows directly into the v1.8.0 database before running migrations
    const seedDb = new DatabaseSync(dbPath);
    try {
      seedDb.exec("PRAGMA foreign_keys = ON;");

      // 1. Seed all 6 dropped legacy standing orders + surviving standing orders (for agents:2)
      const insertOrder = seedDb.prepare(
        `INSERT INTO standing_orders
          (id, name, enabled, command_id, space_id, actor_id, max_per_hour, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, 'agent-alpha', 15, '2026-12-28T11:30:00.000Z', '2026-12-28T11:30:00.000Z')`,
      );
      for (const cmd of droppedCommands) {
        insertOrder.run(`legacy-so-${cmd}`, `Legacy ${cmd}`, cmd, shopSpaceId);
      }
      for (const cmd of survivingSeededCommands) {
        insertOrder.run(`keep-so-${cmd}`, `Keep ${cmd}`, cmd, shopSpaceId);
      }

      // 2. Seed an active 'running' focus session (for today:2 rebuild + idx_focus_one_active)
      seedDb
        .prepare(
          `INSERT INTO focus_sessions
            (id, space_id, item_id, label, planned_minutes, actual_minutes, status, date_key,
             started_at, ended_at, note, deleted_at, created_at, updated_at)
           VALUES (?, ?, ?, 'Finish trim work', 25, 0, 'running', '2026-12-28',
                   '2026-12-28T13:00:00.000Z', NULL, 'In progress before upgrade', NULL,
                   '2026-12-28T13:00:00.000Z', '2026-12-28T13:00:00.000Z')`,
        )
        .run(activeFocusId, shopSpaceId, shopFocusItemId);

      // 3. Seed multi-subtask parents (active & trashed) with intentionally scrambled `position`
      //    keys so core:24 must backfill `sibling_position` strictly by (created_at ASC, rowid ASC)
      const insertItem = seedDb.prepare(
        `INSERT INTO items
          (id, space_id, type, title, description, status_id, priority, parent_id, position,
           cycle_id, completed_at, deleted_at, created_at, updated_at)
         VALUES (?, ?, 'task', ?, '', ?, 'none', ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertItem.run(
        activeParentId,
        shopSpaceId,
        "Active parent with checklist",
        shopTodoStatusId,
        null,
        "a0",
        null,
        null,
        null,
        "2026-12-28T08:00:00.000Z",
        "2026-12-28T08:00:00.000Z",
      );
      // Created order: sub-1 (08:01) < sub-2 (08:02) < sub-3 (08:03, rowid earlier) < sub-4 (08:03, rowid later)
      // Board positions are reversed ("z", "m", "b", "a") to prove core:24 ignores board position
      insertItem.run(
        "mig-sub-active-1",
        shopSpaceId,
        "First added step",
        shopTodoStatusId,
        activeParentId,
        "z0",
        null,
        null,
        null,
        "2026-12-28T08:01:00.000Z",
        "2026-12-28T08:01:00.000Z",
      );
      insertItem.run(
        "mig-sub-active-2",
        shopSpaceId,
        "Second added step",
        shopDoneStatusId,
        activeParentId,
        "m0",
        null,
        "2026-12-28T08:15:00.000Z",
        null,
        "2026-12-28T08:02:00.000Z",
        "2026-12-28T08:15:00.000Z",
      );
      insertItem.run(
        "mig-sub-active-3",
        shopSpaceId,
        "Third added step (tie first)",
        shopTodoStatusId,
        activeParentId,
        "b0",
        null,
        null,
        null,
        "2026-12-28T08:03:00.000Z",
        "2026-12-28T08:03:00.000Z",
      );
      insertItem.run(
        "mig-sub-active-4",
        shopSpaceId,
        "Fourth added step (tie second)",
        shopTodoStatusId,
        activeParentId,
        "a0",
        null,
        null,
        null,
        "2026-12-28T08:03:00.000Z",
        "2026-12-28T08:03:00.000Z",
      );

      // Trashed parent + 2 trashed subtasks (both deleted_at IS NOT NULL)
      insertItem.run(
        trashedParentId,
        shopSpaceId,
        "Trashed parent with checklist",
        shopTodoStatusId,
        null,
        "a1",
        null,
        null,
        "2026-12-28T10:00:00.000Z",
        "2026-12-27T08:00:00.000Z",
        "2026-12-28T10:00:00.000Z",
      );
      insertItem.run(
        "mig-sub-trashed-1",
        shopSpaceId,
        "Trashed step one",
        shopTodoStatusId,
        trashedParentId,
        "z1",
        null,
        null,
        "2026-12-28T10:00:00.000Z",
        "2026-12-27T08:01:00.000Z",
        "2026-12-28T10:00:00.000Z",
      );
      insertItem.run(
        "mig-sub-trashed-2",
        shopSpaceId,
        "Trashed step two",
        shopTodoStatusId,
        trashedParentId,
        "a1",
        null,
        null,
        "2026-12-28T10:00:00.000Z",
        "2026-12-27T08:05:00.000Z",
        "2026-12-28T10:00:00.000Z",
      );

      // 4. Seed a completed cycle and an active cycle with items (for core:25 finished_summary_json)
      const insertCycle = seedDb.prepare(
        `INSERT INTO cycles
          (id, space_id, name, description, start_date, end_date, status, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, '', ?, ?, ?, NULL, '2026-11-15T09:00:00.000Z', '2026-11-28T18:00:00.000Z')`,
      );
      insertCycle.run(
        completedCycleId,
        shopSpaceId,
        "Autumn Prep",
        "2026-11-15",
        "2026-11-28",
        "completed",
      );
      insertCycle.run(
        finishingCycleId,
        shopSpaceId,
        "Year-End Closeout",
        "2026-12-21",
        "2026-12-28",
        "active",
      );

      insertItem.run(
        "mig-cyc-done-1",
        shopSpaceId,
        "Autumn completed task",
        shopDoneStatusId,
        null,
        "c1",
        completedCycleId,
        "2026-11-20T12:00:00.000Z",
        null,
        "2026-11-15T10:00:00.000Z",
        "2026-11-20T12:00:00.000Z",
      );
      insertItem.run(
        "mig-cyc-done-2",
        shopSpaceId,
        "Closeout finished task",
        shopDoneStatusId,
        null,
        "c2",
        finishingCycleId,
        "2026-12-26T12:00:00.000Z",
        null,
        "2026-12-21T10:00:00.000Z",
        "2026-12-26T12:00:00.000Z",
      );
      insertItem.run(
        "mig-cyc-open-3",
        shopSpaceId,
        "Closeout carried task",
        shopTodoStatusId,
        null,
        "c3",
        finishingCycleId,
        null,
        null,
        "2026-12-21T10:05:00.000Z",
        "2026-12-21T10:05:00.000Z",
      );
    } finally {
      seedDb.close();
    }

    // Open with allowMigrate: true and deterministic clock
    let now = new Date("2026-12-28T13:10:00.000Z");
    const core = new B4WorkCore(dbPath, { allowMigrate: true, clock: () => now });
    try {
      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      // --- Verify agents:2 (standing_orders_active_commands) ---
      const orders = core.listStandingOrders();
      const orderCmds: string[] = orders.map((o) => o.commandId).sort();
      expect(orderCmds).toEqual([
        "items.create",
        "items.update",
        "pages.create",
        "pages.update",
        "pages.upsert_daily_log",
      ]);
      for (const dropped of droppedCommands) {
        expect(orderCmds).not.toContain(dropped);
        expect(() =>
          core.conn.db
            .prepare(
              `INSERT INTO standing_orders
                (id, name, enabled, command_id, space_id, actor_id, max_per_hour, created_at, updated_at)
               VALUES (?, 'Bad', 1, ?, NULL, NULL, 10, '2026-12-28T13:10:00.000Z', '2026-12-28T13:10:00.000Z')`,
            )
            .run(`reject-${dropped}`, dropped),
        ).toThrow(/CHECK constraint failed/i);
      }
      // habits.log is permitted after agents:2
      const habitOrder = core.createStandingOrder({
        name: "Auto-log habits",
        commandId: "habits.log",
        enabled: true,
        maxPerHour: 10,
      });
      expect(habitOrder.commandId).toBe("habits.log");

      // --- Verify today:2 (focus_sessions_pause_and_open_ended) ---
      const activeFocus = must(core.getActiveFocusSession(), "migrated running focus session");
      expect(activeFocus).toMatchObject({
        id: activeFocusId,
        spaceId: shopSpaceId,
        itemId: shopFocusItemId,
        label: "Finish trim work",
        plannedMinutes: 25,
        status: "running",
        pausedAt: null,
        pausedMs: 0,
        checkedInAt: null,
      });

      // idx_focus_one_active prevents inserting a second running or paused session
      expect(() =>
        core.conn.db
          .prepare(
            `INSERT INTO focus_sessions
              (id, space_id, item_id, label, planned_minutes, actual_minutes, status, date_key,
               started_at, ended_at, paused_at, paused_ms, checked_in_at, note, deleted_at, created_at, updated_at)
             VALUES ('dup-active', NULL, NULL, 'Overlap', 15, 0, 'running', '2026-12-28',
                     '2026-12-28T13:10:00.000Z', NULL, NULL, 0, NULL, '', NULL,
                     '2026-12-28T13:10:00.000Z', '2026-12-28T13:10:00.000Z')`,
          )
          .run(),
      ).toThrow(/UNIQUE constraint failed/i);

      // CHECK constraints on rebuilt focus_sessions reject out-of-range planned_minutes, negative paused_ms, invalid status
      expect(() =>
        core.conn.db
          .prepare(
            `INSERT INTO focus_sessions
              (id, label, planned_minutes, actual_minutes, status, date_key, started_at, paused_ms, created_at, updated_at)
             VALUES ('bad-planned', 'Bad', 0, 0, 'completed', '2026-12-28', '2026-12-28T13:10:00.000Z', 0,
                     '2026-12-28T13:10:00.000Z', '2026-12-28T13:10:00.000Z')`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        core.conn.db
          .prepare(
            `INSERT INTO focus_sessions
              (id, label, planned_minutes, actual_minutes, status, date_key, started_at, paused_ms, created_at, updated_at)
             VALUES ('bad-paused', 'Bad', 15, 0, 'completed', '2026-12-28', '2026-12-28T13:10:00.000Z', -1,
                     '2026-12-28T13:10:00.000Z', '2026-12-28T13:10:00.000Z')`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);
      expect(() =>
        core.conn.db
          .prepare(
            `INSERT INTO focus_sessions
              (id, label, planned_minutes, actual_minutes, status, date_key, started_at, paused_ms, created_at, updated_at)
             VALUES ('bad-status', 'Bad', 15, 0, 'bogus', '2026-12-28', '2026-12-28T13:10:00.000Z', 0,
                     '2026-12-28T13:10:00.000Z', '2026-12-28T13:10:00.000Z')`,
          )
          .run(),
      ).toThrow(/CHECK constraint failed/i);

      // Post-upgrade pause -> advance 5 min -> resume -> complete -> start open-ended (plannedMinutes: null)
      const paused = core.pauseFocusSession(activeFocusId);
      expect(paused.status).toBe("paused");
      expect(paused.pausedAt).toBe("2026-12-28T13:10:00.000Z");

      now = new Date("2026-12-28T13:15:00.000Z");
      const resumed = core.resumeFocusSession(activeFocusId);
      expect(resumed.status).toBe("running");
      expect(resumed.pausedAt).toBeNull();
      expect(resumed.pausedMs).toBe(5 * 60 * 1000);

      now = new Date("2026-12-28T13:30:00.000Z");
      const completedFocus = core.completeFocusSession({ id: activeFocusId });
      expect(completedFocus.status).toBe("completed");

      const openEnded = core.startFocusSession({ label: "Open session", plannedMinutes: null });
      expect(openEnded.plannedMinutes).toBeNull();
      expect(openEnded.status).toBe("running");

      // --- Verify core:24 (item_sibling_position) ---
      const activeSubtasks = core.listSubtasks(activeParentId);
      expect(activeSubtasks.map((s) => s.id)).toEqual([
        "mig-sub-active-1",
        "mig-sub-active-2",
        "mig-sub-active-3",
        "mig-sub-active-4",
      ]);
      const activeKeys = activeSubtasks.map((s) => s.siblingPosition);
      expect(activeKeys.every((k) => typeof k === "string" && k.length > 0)).toBe(true);
      expect([...activeKeys].sort()).toEqual(activeKeys);
      expect(new Set(activeKeys).size).toBe(4);

      // Trashed parent's trashed subtasks ALSO received strictly ordered sibling_position keys
      const trashedSubRows = core.conn.db
        .prepare(
          `SELECT id, sibling_position FROM items
           WHERE parent_id = ?
           ORDER BY sibling_position ASC`,
        )
        .all(trashedParentId) as Array<{ id: string; sibling_position: string | null }>;
      expect(trashedSubRows.map((r) => r.id)).toEqual(["mig-sub-trashed-1", "mig-sub-trashed-2"]);
      expect(
        trashedSubRows.every(
          (r) => typeof r.sibling_position === "string" && r.sibling_position.length > 0,
        ),
      ).toBe(true);
      expect(
        (trashedSubRows[0]?.sibling_position ?? "") < (trashedSubRows[1]?.sibling_position ?? ""),
      ).toBe(true);

      // Top-level parent keeps sibling_position = null
      expect(core.getItem(activeParentId)?.siblingPosition).toBeNull();

      // --- Verify core:25 (cycle_finished_summary) ---
      const migratedCompleted = must(
        core.listCyclesWithProgress(shopSpaceId).find((c) => c.cycle.id === completedCycleId),
        "migrated completed cycle",
      );
      expect(migratedCompleted.cycle.finishedSummary).toBeNull();
      expect(migratedCompleted.totalItems).toBe(1);
      expect(migratedCompleted.completedItems).toBe(1);

      // Finishing a cycle post-upgrade records a permanent finished_summary_json snapshot
      const finishRes = core.finishCycle(finishingCycleId, {
        moveOpenItemsTo: shopSpringCycleId,
      });
      expect(finishRes.movedItems).toBe(1);
      expect(finishRes.cycle.finishedSummary).toMatchObject({
        totalItems: 2,
        completedItems: 1,
        canceledItems: 0,
        movedItems: 1,
        movedToCycleId: shopSpringCycleId,
        movedToCycleName: "Spring Opening",
      });

      const rawSummary = core.conn.db
        .prepare("SELECT finished_summary_json FROM cycles WHERE id = ?")
        .get(finishingCycleId) as { finished_summary_json: string | null };
      expect(rawSummary.finished_summary_json).not.toBeNull();

      // Deleting the finished item later does not rewrite the snapshot
      core.deleteItem("mig-cyc-done-2");
      const afterDeleteProgress = must(
        core.listCyclesWithProgress(shopSpaceId).find((c) => c.cycle.id === finishingCycleId),
        "finished cycle after item delete",
      );
      expect(afterDeleteProgress.totalItems).toBe(2);
      expect(afterDeleteProgress.completedItems).toBe(1);

      // Final foreign key integrity check after all migrations and post-upgrade mutations
      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
    } finally {
      core.close();
    }
  });
});
