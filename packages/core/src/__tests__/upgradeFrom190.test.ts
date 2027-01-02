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
const FIXTURE_SQL_PATH = resolve(__dirname, "../../../../tests/fixtures/release-1.9.0.sql");
const FIXTURE_SQL = readFileSync(FIXTURE_SQL_PATH, "utf8");

const tempDirs: string[] = [];

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

function makeTempDir(prefix = "b4work-upgrade-190-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function load190FixtureDb(dir: string, filename = "state.sqlite"): string {
  const dbPath = join(dir, filename);
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec(FIXTURE_SQL);
  } finally {
    raw.close();
  }
  return dbPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("Opening and upgrading from the real v1.9.0 release fixture", () => {
  it("loads cleanly with all 43 v1.9.0 migrations, strict Space/List invariants, and every workspace primitive preserved", () => {
    const dir = makeTempDir();
    const dbPath = load190FixtureDb(dir);

    const beforeDb = new DatabaseSync(dbPath, { readOnly: true });
    const migrationsBefore = (
      beforeDb.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as { cnt: number }
    ).cnt;
    beforeDb.close();
    expect(migrationsBefore).toBe(43);

    const core = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      const liveMigs = (
        core.conn.db.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as {
          cnt: number;
        }
      ).cnt;
      expect(liveMigs).toBeGreaterThanOrEqual(43);

      // Strict Space -> List SSOT invariants (core:32 + core:33)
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

      // Bootstrap, spaces, pins, smart views, daily capacity, and config-driven inboxListId
      const bootstrap = core.getBootstrap({ dateKey: "2026-12-30" });
      expect(bootstrap.spaces.map((s) => s.space.name)).toEqual(
        expect.arrayContaining(["Personal", "Studio", "Garden", "Archived Attic"]),
      );
      expect(bootstrap.pins.length).toBe(3);
      expect((bootstrap.smartViews ?? []).map((v) => v.name)).toContain("Studio High Priority");
      expect(core.getDailyCapacityMinutes()).toBe(360);

      const personal = must(
        core.listSpaces().find((s) => s.name === "Personal"),
        "Personal space",
      );
      const personalInbox = must(
        core.listLists(personal.id).find((l) => l.name === "Inbox"),
        "Personal Inbox list",
      );
      expect(bootstrap.inboxListId).toBe(personalInbox.id);

      const intakeItems = core.listItems({ intakeOnly: true, limit: 100 });
      expect(intakeItems.some((i) => i.title === "Sort receipt folder from harbor supply")).toBe(
        true,
      );
      expect(intakeItems.some((i) => i.title === "Renew studio insurance policy")).toBe(false);

      // Studio Space: lists (active + archived), per-Space nested statuses, 4-level subtasks, list-scoped page
      const studio = must(
        core.listSpaces().find((s) => s.name === "Studio"),
        "Studio space",
      );
      expect(studio.settings.subtaskStatuses).toBe("space");

      const studioLists = core.listLists(studio.id, { includeArchived: true });
      const launchList = must(
        studioLists.find((l) => l.name === "Launch"),
        "Launch list",
      );
      expect(studioLists.some((l) => l.name === "General" && l.archivedAt === null)).toBe(true);
      expect(studioLists.some((l) => l.name === "Operations" && l.archivedAt === null)).toBe(true);
      expect(studioLists.some((l) => l.name === "Archive Prep" && l.archivedAt !== null)).toBe(
        true,
      );

      const studioItems = core.listItems({
        spaceId: studio.id,
        topLevelOnly: false,
        includeCompleted: true,
        limit: 200,
      });
      const epic = must(
        studioItems.find((i) => i.title === "Launch online storefront"),
        "Launch online storefront",
      );
      const checkout = must(
        studioItems.find((i) => i.title === "Build checkout flow"),
        "Build checkout flow",
      );
      const webhook = must(
        studioItems.find((i) => i.title === "Implement payment webhook handler"),
        "Implement payment webhook handler",
      );
      const retry = must(
        studioItems.find((i) => i.title === "Verify idempotent retry backoff"),
        "Verify idempotent retry backoff",
      );
      expect(epic.listId).toBe(launchList.id);
      expect(checkout.parentId).toBe(epic.id);
      expect(webhook.parentId).toBe(checkout.id);
      expect(retry.parentId).toBe(webhook.id);

      const studioStatuses = core.listStatuses(studio.id);
      const reviewStatus = must(
        studioStatuses.find((s) => s.name === "In Review"),
        "In Review status",
      );
      expect(checkout.statusId).toBe(reviewStatus.id);

      // List-scoped doc page & revisions
      const launchPages = core.listPages({ spaceId: studio.id, listId: launchList.id });
      const checklistPage = must(
        launchPages.find((p) => p.title === "Launch Readiness Checklist"),
        "Launch Readiness Checklist page",
      );
      expect(checklistPage.listId).toBe(launchList.id);
      expect(core.listPageRevisions(checklistPage.id).length).toBeGreaterThanOrEqual(2);

      // Completed cycle keeps archived completed item counted
      const autumnCycle = must(
        core.listCyclesWithProgress(studio.id).find((c) => c.cycle.name === "Autumn Polish"),
        "Autumn Polish cycle",
      );
      expect(autumnCycle.cycle.status).toBe("completed");
      expect(autumnCycle.completedItems).toBeGreaterThanOrEqual(1);

      // Habits: boolean with targetHistory & streaks, numeric with dailyTarget/unit/breaks
      const habits = core.listHabits({ dateKey: "2026-12-30" });
      const walkHabit = must(
        habits.find((h) => h.habit.title === "Morning walk"),
        "Morning walk habit",
      );
      expect(walkHabit.habit.targetPerWeek).toBe(5);
      expect(walkHabit.habit.targetHistory.length).toBeGreaterThanOrEqual(1);
      expect(walkHabit.weeksInARow).toBeGreaterThanOrEqual(2);

      const hydrationHabit = must(
        habits.find((h) => h.habit.title === "Hydration"),
        "Hydration habit",
      );
      expect(hydrationHabit.habit.dailyTarget).toBe(2);
      expect(hydrationHabit.habit.unit).toBe("liters");
      expect(hydrationHabit.habit.breaks.length).toBe(1);

      // Agent handoff, open questions, edited & approved comments, reads, redacted event, mirror_state
      const agentTask = must(
        studioItems.find((i) => i.title === "Compare awning fabric samples"),
        "Compare awning fabric samples",
      );
      expect(agentTask.waitingOn).toBe("me");
      const openQ = (agentTask.meta as { openQuestions?: { items?: unknown[] } }).openQuestions;
      expect(openQ?.items?.length).toBe(2);

      const epicComments = core.listItemComments(epic.id);
      expect(epicComments.some((c) => c.editedAt !== null)).toBe(true);
      expect(epicComments.some((c) => c.kind === "approved")).toBe(true);
      expect(
        (
          core.conn.db
            .prepare("SELECT COUNT(*) AS cnt FROM agent_item_reads WHERE item_id = ?")
            .get(epic.id) as { cnt: number }
        ).cnt,
      ).toBeGreaterThanOrEqual(1);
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

      // Trash preserves trashed Space, list, cycle, habit, and linked item + page
      const trash = core.listTrash({});
      expect(trash.some((t) => t.entityType === "space" && t.title === "Old Shed")).toBe(true);
      expect(trash.some((t) => t.entityType === "list" && t.title === "Old Prototype")).toBe(true);
      expect(trash.some((t) => t.entityType === "cycle" && t.title === "Canceled Dry Run")).toBe(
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

      // FTS5 search and JSON export round-trip cleanly
      expect(core.search("idempotent").some((r) => r.entityType === "item")).toBe(true);
      expect(core.search("Satin").some((r) => r.entityType === "page")).toBe(true);
      expect(core.search("Sunday").some((r) => r.entityType === "item")).toBe(true);

      const exported = buildWorkspaceJsonExport(core, { includeHistory: true });
      expect(exported.spaces.length).toBeGreaterThanOrEqual(4);
      expect((exported.lists ?? []).length).toBeGreaterThanOrEqual(6);
      expect(exported.items.length).toBeGreaterThanOrEqual(15);
      expect(exported.pages.length).toBeGreaterThanOrEqual(3);
      expect(exported.habits.length).toBeGreaterThanOrEqual(2);
      expect(exported.focusSessions.length).toBe(2);
      expect(exported.proposals.length).toBe(2);
      expect(exported.standingOrders.length).toBe(1);
    } finally {
      core.close();
    }
  });

  it("refuses opening without allowMigrate when a pending migration exists, backs up before upgrading, and allows estimates above 8 hours", () => {
    const dir = makeTempDir();
    const dbPath = load190FixtureDb(dir);

    const hashBefore = createHash("sha256").update(readFileSync(dbPath)).digest("hex");
    expect(() => new B4WorkCore(dbPath)).toThrow(OLDER_SCHEMA_ERROR_MESSAGE);
    expect(createHash("sha256").update(readFileSync(dbPath)).digest("hex")).toBe(hashBefore);
    expect(listBackups(dbPath)).toEqual([]);

    const clock = () => new Date(2027, 0, 1, 13, 30, 0);
    const core = new B4WorkCore(dbPath, { allowMigrate: true, clock });
    try {
      const backupPath = must(core.conn.preUpgradeBackupPath, "preUpgradeBackupPath");
      expect(verifySqliteBackup(backupPath).ok).toBe(true);

      const liveMigs = (
        core.conn.db.prepare("SELECT COUNT(*) AS cnt FROM schema_migrations").get() as {
          cnt: number;
        }
      ).cnt;
      expect(liveMigs).toBe(44);
      expect(core.listSpaces().length).toBeGreaterThanOrEqual(3);

      // core:34 widens estimated_minutes above 480m (e.g. 10h = 600m, 2d = 960m, 1w = 2400m)
      const studio = must(
        core.listSpaces().find((s) => s.name === "Studio"),
        "Studio space",
      );
      const longItem = core.createItem({
        spaceId: studio.id,
        title: "Multi-day renovation",
        estimatedMinutes: 2400,
      });
      expect(longItem.estimatedMinutes).toBe(2400);
    } finally {
      core.close();
    }

    // Reopening after upgrade succeeds without allowMigrate and creates no second backup
    const reopened = new B4WorkCore(dbPath);
    try {
      expect(reopened.conn.preUpgradeBackupPath).toBeNull();
      expect(
        reopened.listItems({ titleContains: "Multi-day renovation" })[0]?.estimatedMinutes,
      ).toBe(2400);
    } finally {
      reopened.close();
    }
  });
});
