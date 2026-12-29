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
    if (dir) rmSync(dir, { recursive: true, force: true });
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
      expect(liveMigs).toBe(39);
      // Verify core:28 added projects table and items.project_id cleanly
      expect(
        core.conn.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'")
          .get(),
      ).toBeTruthy();
      expect(
        (core.conn.db.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>).some(
          (col) => col.name === "project_id",
        ),
      ).toBe(true);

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
      expect(liveMigs).toBe(39);
      // Verify core:28 added projects table and items.project_id cleanly
      expect(
        core.conn.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'")
          .get(),
      ).toBeTruthy();
      expect(
        (core.conn.db.prepare("PRAGMA table_info(items)").all() as Array<{ name: string }>).some(
          (col) => col.name === "project_id",
        ),
      ).toBe(true);
      const habits = core.listHabits({ dateKey: "2026-12-28", includeArchived: true });
      expect(habits.length).toBeGreaterThanOrEqual(2);
      expect(new Set(habits.map((h) => h.habit.position)).size).toBe(habits.length);
    } finally {
      core.close();
    }
  });
});
