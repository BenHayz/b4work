import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore, B4WorkError, isB4WorkError, SqliteTransactionAbortedError } from "../index.ts";

describe("SqliteConnection nested transaction / dryRun auto-rollback safety", () => {
  it("detects SQLite ON CONFLICT ROLLBACK inside a nested transaction, blocks subsequent autocommit writes, and keeps commitFrames clean", () => {
    const core = new B4WorkCore(":memory:");
    try {
      core.conn.db.exec(`
        CREATE TABLE rollback_probe (
          id INTEGER PRIMARY KEY,
          tag TEXT NOT NULL UNIQUE ON CONFLICT ROLLBACK
        );
        INSERT INTO rollback_probe (id, tag) VALUES (1, 'existing');
      `);

      const prePreparedInsert = core.conn.db.prepare(
        "INSERT INTO rollback_probe (id, tag) VALUES (?, ?)",
      );
      const afterCommitCalls: string[] = [];
      let nestedError: unknown = null;
      let postAbortPrepareError: unknown = null;
      let postAbortExecError: unknown = null;
      let postAbortPreparedStmtError: unknown = null;
      let postAbortNestedTxError: unknown = null;

      expect(() => {
        core.conn.transaction(() => {
          core.conn.afterCommit(() => afterCommitCalls.push("outer-aborted"));
          core.conn.db
            .prepare("INSERT INTO rollback_probe (id, tag) VALUES (?, ?)")
            .run(2, "outer-before");

          try {
            core.conn.transaction(() => {
              core.conn.afterCommit(() => afterCommitCalls.push("inner-aborted"));
              // Triggers SQLite engine-level auto-rollback of the ENTIRE outer transaction!
              core.conn.db
                .prepare("INSERT INTO rollback_probe (id, tag) VALUES (?, ?)")
                .run(3, "existing");
            });
          } catch (err) {
            nestedError = err;
          }

          // Even when the outer caller caught the nested error, subsequent SQL must NEVER
          // silently execute in autocommit mode!
          try {
            core.conn.db
              .prepare("INSERT INTO rollback_probe (id, tag) VALUES (?, ?)")
              .run(4, "would-be-autocommit-prepare");
          } catch (err) {
            postAbortPrepareError = err;
          }
          try {
            core.conn.db.exec(
              "INSERT INTO rollback_probe (id, tag) VALUES (5, 'would-be-autocommit-exec');",
            );
          } catch (err) {
            postAbortExecError = err;
          }
          try {
            prePreparedInsert.run(6, "would-be-autocommit-preprepared");
          } catch (err) {
            postAbortPreparedStmtError = err;
          }
          try {
            core.conn.transaction(() => {
              core.conn.db.exec(
                "INSERT INTO rollback_probe (id, tag) VALUES (7, 'would-be-nested-commit');",
              );
            });
          } catch (err) {
            postAbortNestedTxError = err;
          }
        });
      }).toThrow(SqliteTransactionAbortedError);

      expect(nestedError).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(isB4WorkError(nestedError)).toBe(false);
      expect(postAbortPrepareError).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(postAbortExecError).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(postAbortPreparedStmtError).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(postAbortNestedTxError).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(afterCommitCalls).toEqual([]);

      // Zero partial or autocommit rows leaked into the table!
      const rows = core.conn.db
        .prepare("SELECT id, tag FROM rollback_probe ORDER BY id")
        .all() as Array<{ id: number; tag: string }>;
      expect(rows).toEqual([{ id: 1, tag: "existing" }]);

      // Connection and commitFrames remain completely clean for subsequent transactions
      expect(core.conn.db.isTransaction).toBe(false);
      core.conn.transaction(() => {
        core.conn.afterCommit(() => afterCommitCalls.push("next-ok"));
        core.conn.db
          .prepare("INSERT INTO rollback_probe (id, tag) VALUES (?, ?)")
          .run(10, "recovered");
      });
      expect(afterCommitCalls).toEqual(["next-ok"]);
      expect(core.conn.db.prepare("SELECT id, tag FROM rollback_probe ORDER BY id").all()).toEqual([
        { id: 1, tag: "existing" },
        { id: 10, tag: "recovered" },
      ]);
    } finally {
      core.close();
    }
  });

  it("throws SqliteTransactionAbortedError (never B4WorkError) when a nested transaction or dryRun rolls back the outer transaction", () => {
    const core = new B4WorkCore(":memory:");
    try {
      core.conn.db.exec("CREATE TABLE tx_rows (val TEXT NOT NULL);");
      const callbacks: string[] = [];

      // 1. Nested transaction runs explicit ROLLBACK and throws a domain B4WorkError ->
      //    must still escalate as non-recoverable SqliteTransactionAbortedError (NOT B4WorkError)!
      let caughtFromNestedTx: unknown = null;
      expect(() => {
        core.conn.transaction(() => {
          core.conn.afterCommit(() => callbacks.push("outer-1"));
          core.conn.db.prepare("INSERT INTO tx_rows (val) VALUES (?)").run("outer-1");
          try {
            core.conn.transaction(() => {
              core.conn.db.exec("ROLLBACK;");
              throw new B4WorkError("VALIDATION", "domain error after rollback");
            });
          } catch (err) {
            caughtFromNestedTx = err;
          }
          // Swallowing the error still cannot let outer commit succeed
        });
      }).toThrow(SqliteTransactionAbortedError);
      expect(caughtFromNestedTx).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(isB4WorkError(caughtFromNestedTx)).toBe(false);

      // 2. Nested dryRun runs explicit ROLLBACK and returns normally ->
      //    must NOT swallow "no such savepoint"; must abort outer transaction!
      let caughtFromNestedDryRun: unknown = null;
      expect(() => {
        core.conn.transaction(() => {
          core.conn.afterCommit(() => callbacks.push("outer-2"));
          core.conn.db.prepare("INSERT INTO tx_rows (val) VALUES (?)").run("outer-2");
          try {
            core.conn.dryRun(() => {
              core.conn.db.exec("ROLLBACK;");
              return "looks-fine";
            });
          } catch (err) {
            caughtFromNestedDryRun = err;
          }
          // Any further write attempt is blocked immediately
          core.conn.db.prepare("INSERT INTO tx_rows (val) VALUES (?)").run("leaked-after-dryrun");
        });
      }).toThrow(SqliteTransactionAbortedError);
      expect(caughtFromNestedDryRun).toBeInstanceOf(SqliteTransactionAbortedError);
      expect(isB4WorkError(caughtFromNestedDryRun)).toBe(false);

      expect(callbacks).toEqual([]);
      expect(core.conn.db.prepare("SELECT val FROM tx_rows").all()).toEqual([]);
      expect(core.conn.db.isTransaction).toBe(false);

      // 3. Normal nested savepoint/dryRun throwing B4WorkError (outer tx STILL alive) propagates
      //    B4WorkError intact and allows the outer transaction to commit cleanly!
      core.conn.transaction(() => {
        core.conn.afterCommit(() => callbacks.push("outer-3"));
        core.conn.db.prepare("INSERT INTO tx_rows (val) VALUES (?)").run("outer-3-kept");

        expect(() =>
          core.conn.transaction(() => {
            core.conn.db.prepare("INSERT INTO tx_rows (val) VALUES (?)").run("nested-rolled-back");
            throw new B4WorkError("VALIDATION", "recoverable domain error");
          }),
        ).toThrow(B4WorkError);

        expect(() =>
          core.conn.dryRun(() => {
            core.conn.db.prepare("INSERT INTO tx_rows (val) VALUES (?)").run("dryrun-rolled-back");
            throw new B4WorkError("CONFLICT", "recoverable dryrun error");
          }),
        ).toThrow(B4WorkError);
      });

      expect(callbacks).toEqual(["outer-3"]);
      expect(core.conn.db.prepare("SELECT val FROM tx_rows").all()).toEqual([
        { val: "outer-3-kept" },
      ]);
    } finally {
      core.close();
    }
  });
});

describe("Foreign-key indexes migration (core:29)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  function explainDeleteScans(db: DatabaseSync, table: string): string[] {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE id = ?`)
      .all("nonexistent-id") as Array<{ detail: string }>;
    return plan.map((row) => row.detail).filter((detail) => /\bSCAN\b/i.test(detail));
  }

  it("uses index SEARCH with zero full table SCANs on FK-checked DELETEs and passes PRAGMA foreign_key_check", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const hasMig29 = core.conn.db
        .prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 29")
        .get();
      expect(hasMig29).toBeTruthy();

      expect(core.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);

      for (const table of ["items", "spaces", "statuses", "cycles", "projects"] as const) {
        const scans = explainDeleteScans(core.conn.db, table);
        expect(scans, `Unexpected SCAN in EXPLAIN QUERY PLAN DELETE FROM ${table}`).toEqual([]);
      }
    } finally {
      core.close();
    }
  });

  it("upgrades an existing pre-core:29 database cleanly and eliminates all FK DELETE table scans", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-fk-mig-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "state.sqlite");

    const initial = new B4WorkCore(dbPath);
    const { space } = initial.createSpace({ name: "Workshop", template: "project" });
    const project = initial.createProject({ spaceId: space.id, name: "Bench" });
    const parent = initial.createItem({ spaceId: space.id, projectId: project.id, title: "Frame" });
    initial.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Cut legs",
    });
    initial.createItemComment({ itemId: parent.id, kind: "note", body: "Check oak stock" });
    initial.close();

    // Simulate a pre-core:29 database with the older partial indexes and missing FK indexes
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 29;
        DROP INDEX IF EXISTS idx_items_parent;
        CREATE INDEX idx_items_parent ON items(parent_id) WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
        DROP INDEX IF EXISTS idx_items_status_id;
        DROP INDEX IF EXISTS idx_items_cycle;
        CREATE INDEX idx_items_cycle ON items(cycle_id) WHERE deleted_at IS NULL AND cycle_id IS NOT NULL;
        DROP INDEX IF EXISTS idx_items_project;
        CREATE INDEX idx_items_project ON items(project_id) WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_items_space_id;
        DROP INDEX IF EXISTS idx_item_comments_item;
        CREATE INDEX idx_item_comments_item ON item_comments(item_id, created_at ASC) WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_focus_item;
        CREATE INDEX idx_focus_item ON focus_sessions(item_id) WHERE item_id IS NOT NULL AND deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_focus_space;
        DROP INDEX IF EXISTS idx_pages_linked_item;
        CREATE INDEX idx_pages_linked_item ON pages(linked_item_id) WHERE deleted_at IS NULL AND linked_item_id IS NOT NULL;
        DROP INDEX IF EXISTS idx_pages_space;
        CREATE INDEX idx_pages_space ON pages(space_id) WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_proposals_based_on_item;
        DROP INDEX IF EXISTS idx_proposals_space;
        DROP INDEX IF EXISTS idx_standing_orders_space;
        DROP INDEX IF EXISTS idx_labels_space;
        CREATE INDEX idx_labels_space ON labels(space_id) WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_cycles_space;
        CREATE INDEX idx_cycles_space ON cycles(space_id, start_date DESC) WHERE deleted_at IS NULL;
        DROP INDEX IF EXISTS idx_habits_space;
        DROP INDEX IF EXISTS idx_field_defs_space;
        DROP INDEX IF EXISTS idx_module_configs_space_fk;
        DROP INDEX IF EXISTS idx_projects_space_fk;
        PRAGMA wal_checkpoint(TRUNCATE);
      `);
      raw.exec("PRAGMA foreign_keys = ON;");
      expect(explainDeleteScans(raw, "items").length).toBeGreaterThan(0);
      expect(explainDeleteScans(raw, "spaces").length).toBeGreaterThan(0);
      expect(explainDeleteScans(raw, "statuses").length).toBeGreaterThan(0);
      expect(explainDeleteScans(raw, "cycles").length).toBeGreaterThan(0);
    } finally {
      raw.close();
    }

    const upgraded = new B4WorkCore(dbPath, { allowMigrate: true, backupBeforeMigrate: false });
    try {
      expect(upgraded.conn.db.prepare("PRAGMA foreign_key_check;").all()).toEqual([]);
      for (const table of ["items", "spaces", "statuses", "cycles", "projects"] as const) {
        expect(explainDeleteScans(upgraded.conn.db, table)).toEqual([]);
      }
      expect(upgraded.listItems({ spaceId: space.id }).length).toBe(2);
    } finally {
      upgraded.close();
    }
  });
});
