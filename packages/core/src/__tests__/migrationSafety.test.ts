import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  B4WorkCore,
  createSqliteBackup,
  isValidBackupFilename,
  listBackups,
  OLDER_SCHEMA_ERROR_MESSAGE,
  verifySqliteBackup,
} from "../index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "b4work-mig-safety-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function makeOlderSchemaDb(dbPath: string): { itemTitle: string } {
  const core = new B4WorkCore(dbPath);
  const { space } = core.createSpace({ name: "Archive", template: "project" });
  core.createItem({ spaceId: space.id, title: "Keep me safe across upgrade" });
  core.close();

  // Checkpoint WAL into main file and roll back migration core:14 (mirror_state) to simulate a pre-core:14 DB.
  const raw = new DatabaseSync(dbPath);
  try {
    raw.exec("DROP TABLE IF EXISTS mirror_state;");
    raw.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 14;");
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    raw.close();
  }
  return { itemTitle: "Keep me safe across upgrade" };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Database migration safety & pre-upgrade backups", () => {
  it("initializes brand-new empty file and :memory: databases cleanly without creating pre-upgrade backups", () => {
    const mem = new B4WorkCore(":memory:");
    expect(mem.conn.preUpgradeBackupPath).toBeNull();
    mem.createItem({ title: "Memory task" });
    mem.close();

    const dir = makeTempDir();
    const dbPath = join(dir, "fresh.sqlite");
    const fresh = new B4WorkCore(dbPath);
    expect(fresh.conn.preUpgradeBackupPath).toBeNull();
    fresh.createItem({ title: "Fresh file task" });
    fresh.close();

    expect(listBackups(dbPath)).toEqual([]);

    // Reopening an existing DB at the same schema version works with default allowMigrate: false
    const reopened = new B4WorkCore(dbPath);
    expect(reopened.conn.preUpgradeBackupPath).toBeNull();
    expect(reopened.listItems().map((i) => i.title)).toContain("Fresh file task");
    reopened.close();
  });

  it("refuses migrating an existing older-schema database by default without mutating a single byte", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "older.sqlite");
    makeOlderSchemaDb(dbPath);

    const hashBefore = sha256(dbPath);

    expect(() => new B4WorkCore(dbPath)).toThrow(OLDER_SCHEMA_ERROR_MESSAGE);
    expect(() => new B4WorkCore(dbPath, { allowMigrate: false })).toThrow(
      "This data is from an older B4Work. Start it once to bring it up to date.",
    );

    expect(sha256(dbPath)).toBe(hashBefore);
    expect(listBackups(dbPath)).toEqual([]);
  });

  it("automatically saves and verifies a pre-upgrade backup before migrating when allowMigrate is true", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "upgrade.sqlite");
    const { itemTitle } = makeOlderSchemaDb(dbPath);
    let now = new Date(2026, 11, 22, 14, 30, 0);
    const clock = () => now;

    const upgraded = new B4WorkCore(dbPath, { allowMigrate: true, clock });
    try {
      const backupPath = upgraded.conn.preUpgradeBackupPath;
      expect(backupPath).toBeTruthy();
      const backupName = basename(backupPath ?? "");
      expect(backupName).toMatch(/^b4work-before-upgrade-2026-12-22-143000\.sqlite$/);
      expect(isValidBackupFilename(backupName)).toBe(true);
      expect(listBackups(dbPath).map((b) => b.filename)).toContain(backupName);

      // The pre-upgrade backup is verified and still holds the pre-migration schema!
      const report = verifySqliteBackup(backupPath ?? "");
      expect(report.ok).toBe(true);
      expect(report.counts.items).toBe(1);

      const backupDb = new DatabaseSync(backupPath ?? "", { readOnly: true });
      try {
        const hasMig14InBackup = backupDb
          .prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 14")
          .get();
        expect(hasMig14InBackup).toBeUndefined();
        const hasMirrorTableInBackup = backupDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mirror_state'")
          .get();
        expect(hasMirrorTableInBackup).toBeUndefined();
      } finally {
        backupDb.close();
      }

      // The live database now has migration 14 (mirror_state) applied and all data intact.
      const hasMig14Live = upgraded.conn.db
        .prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 14")
        .get();
      expect(hasMig14Live).toBeTruthy();
      const hasMirrorTableLive = upgraded.conn.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mirror_state'")
        .get();
      expect(hasMirrorTableLive).toBeTruthy();
      expect(upgraded.listItems().map((i) => i.title)).toContain(itemTitle);

      // Regular backup retention pruning across multiple days does not misparse or delete pre-upgrade backups.
      for (let day = 23; day <= 26; day += 1) {
        now = new Date(2026, 11, day, 9, 0, 0);
        createSqliteBackup(upgraded, { maxBackups: 1 });
      }
      expect(listBackups(dbPath).map((b) => b.filename)).toContain(backupName);
    } finally {
      upgraded.close();
    }

    // Reopening the already-upgraded DB with allowMigrate: true does NOT create another pre-upgrade backup
    const again = new B4WorkCore(dbPath, { allowMigrate: true, clock });
    try {
      expect(again.conn.preUpgradeBackupPath).toBeNull();
    } finally {
      again.close();
    }
    expect(
      listBackups(dbPath).filter((b) => b.filename.startsWith("b4work-before-upgrade-")),
    ).toHaveLength(1);
  });

  it("handles allowMigrate: true cleanly on :memory: databases without touching the filesystem", () => {
    const core = new B4WorkCore(":memory:", { allowMigrate: true });
    expect(core.conn.preUpgradeBackupPath).toBeNull();
    core.createItem({ title: "In-memory migrate" });
    core.close();
  });

  it("enables Agents by default on new habits-template Spaces while core:18 keeps existing pre-upgrade ones off (#111)", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "habits-upgrade.sqlite");

    // Create a DB with two habits-template Spaces: one untouched, one explicitly enabled for Agents
    const initial = new B4WorkCore(dbPath);
    const legacyOff = initial.createSpace({ name: "Routines", template: "habits" }).space;
    const legacyExplicitOn = initial.createSpace({ name: "Guitar", template: "habits" }).space;
    initial.setModuleConfig("agents", { spaceId: legacyExplicitOn.id, enabled: true });
    // Also a brand-new habits Space starts with Agents enabled now
    expect(initial.isModuleEnabled("agents", legacyOff.id)).toBe(true);
    initial.close();

    // Roll back migration core:18 and simulate pre-core:18 state (no explicit agents row on legacyOff)
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 18;");
      raw
        .prepare("DELETE FROM module_configs WHERE module_id = 'agents' AND space_id = ?")
        .run(legacyOff.id);
      raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      raw.close();
    }

    // Upgrading with allowMigrate: true pins legacyOff to Agents OFF, keeps legacyExplicitOn ON,
    // and newly created habits Spaces after upgrade start with Agents ON.
    const upgraded = new B4WorkCore(dbPath, { allowMigrate: true });
    try {
      expect(upgraded.isModuleEnabled("agents", legacyOff.id)).toBe(false);
      expect(upgraded.isModuleEnabled("agents", legacyExplicitOn.id)).toBe(true);
      const freshHabits = upgraded.createSpace({ name: "Piano", template: "habits" }).space;
      expect(upgraded.isModuleEnabled("agents", freshHabits.id)).toBe(true);
    } finally {
      upgraded.close();
    }
  });
});
