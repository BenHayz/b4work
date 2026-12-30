import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  B4WorkCore,
  createPreUpgradeBackup,
  createSqliteBackup,
  getBackupsDir,
  prepareLiveSqliteInspection,
  readBackupStatus,
  recordBackupFailure,
  snapshotLiveSqliteDatabaseSync,
} from "@b4work/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { appCommands } from "../cli-app.ts";
import { inspectWorkspaceHealth } from "../cli-commands.ts";

const HUMAN_TOKEN = "human-backup-token-0123456789abcdef";
const AGENT_TOKEN = "agent-backup-token-0123456789abcdef";

function headers(token = HUMAN_TOKEN) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

function corruptOpenTablePage(core: B4WorkCore, tableName: string): void {
  core.conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const row = core.conn.db
    .prepare("SELECT pageno FROM dbstat WHERE name = ? ORDER BY pageno DESC LIMIT 1")
    .get(tableName) as { pageno: number } | undefined;
  const pageSize = (core.conn.db.prepare("PRAGMA page_size;").get() as { page_size: number })
    .page_size;
  const pageCount = (core.conn.db.prepare("PRAGMA page_count;").get() as { page_count: number })
    .page_count;
  const targetPage = row?.pageno ?? pageCount;
  const fd = openSync(core.dbPath, "r+");
  try {
    writeSync(fd, Buffer.alloc(pageSize, 0xaa), 0, pageSize, (targetPage - 1) * pageSize);
  } finally {
    closeSync(fd);
  }
  core.conn.db.exec("PRAGMA cache_size = 0; PRAGMA shrink_memory;");
}

describe("Server backup integrity, corrupt DB recovery, status counting, and doctor checks (#173)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("POST /api/backups returns plain-language errors on corruption, GET /api/today & /api/bootstrap surface DATABASE_CORRUPT, and live restore recovers", async () => {
    const dir = makeTempDir("b4work-srv-corrupt-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    try {
      for (let i = 0; i < 60; i += 1) {
        core.createItem({
          title: `Work item ${i} ${"details ".repeat(25)}`,
          scheduledFor: core.todayDateKey(),
        });
      }
      const goodBackup = createSqliteBackup(core);
      const backupsDir = getBackupsDir(dbPath) ?? "";

      // Corrupt items table pages on the live open DB
      corruptOpenTablePage(core, "items");

      // 1. POST /api/backups returns a plain-language DATABASE_CORRUPT error and leaves no 0-byte file
      const backupRes = await app.request("/api/backups", {
        method: "POST",
        headers: headers(),
        body: "{}",
      });
      expect(backupRes.status).toBe(500);
      const backupBody = (await backupRes.json()) as {
        error: string;
        code: string;
        details?: { corrupt?: boolean; lastGoodBackup?: { filename: string; createdAt: string } };
      };
      expect(backupBody.code).toBe("DATABASE_CORRUPT");
      expect(backupBody.error).toMatch(/database is damaged/i);
      expect(backupBody.error).not.toBe("Internal server error");
      expect(backupBody.details?.lastGoodBackup?.filename).toBe(goodBackup.filename);
      expect(readdirSync(backupsDir)).toEqual([goodBackup.filename]);

      // 2. GET /api/today and GET /api/bootstrap return structured DATABASE_CORRUPT with lastGoodBackup
      const todayRes = await app.request(`/api/today?date=${core.todayDateKey()}`, {
        headers: headers(),
      });
      expect(todayRes.status).toBe(500);
      const todayBody = (await todayRes.json()) as {
        code: string;
        error: string;
        details?: { lastGoodBackup?: { filename: string } };
      };
      expect(todayBody.code).toBe("DATABASE_CORRUPT");
      expect(todayBody.details?.lastGoodBackup?.filename).toBe(goodBackup.filename);

      const bootRes = await app.request("/api/bootstrap", { headers: headers() });
      expect(bootRes.status).toBe(500);
      const bootBody = (await bootRes.json()) as {
        code: string;
        details?: { lastGoodBackup?: { filename: string } };
      };
      expect(bootBody.code).toBe("DATABASE_CORRUPT");
      expect(bootBody.details?.lastGoodBackup?.filename).toBe(goodBackup.filename);

      // 3. GET /api/backups STILL works even while the DB is damaged
      const listRes = await app.request("/api/backups", { headers: headers() });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { backups: Array<{ filename: string }> };
      expect(listBody.backups.map((b) => b.filename)).toContain(goodBackup.filename);

      // 4. Live restore from the last good backup recovers the running server and clears backup status
      const restoreRes = await app.request(
        `/api/backups/${encodeURIComponent(goodBackup.filename)}/restore`,
        { method: "POST", headers: headers(), body: "{}" },
      );
      expect(restoreRes.status).toBe(200);
      expect(readBackupStatus(dbPath)).toBeNull();

      const recoveredBoot = await app.request("/api/bootstrap", { headers: headers() });
      expect(recoveredBoot.status).toBe(200);
      const recoveredBody = (await recoveredBoot.json()) as { backupProblem?: unknown };
      expect(recoveredBody.backupProblem).toBeNull();
    } finally {
      core.close();
    }
  });

  it("hides backupProblem from scoped agent bootstrap while showing it to the human UI", async () => {
    const dir = makeTempDir("b4work-srv-agent-bk-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    try {
      const snap = createSqliteBackup(core);
      recordBackupFailure(dbPath, {
        reason: "the database is damaged",
        message: "Your B4Work database is damaged.",
        corrupt: true,
        at: core.nowIso(),
      });

      const humanBoot = (await (
        await app.request("/api/bootstrap", { headers: headers(HUMAN_TOKEN) })
      ).json()) as { backupProblem?: { corrupt: boolean; lastGoodBackup?: { filename: string } } };
      expect(humanBoot.backupProblem).toMatchObject({
        corrupt: true,
        lastGoodBackup: { filename: snap.filename },
      });

      const agentBoot = (await (
        await app.request("/api/bootstrap", { headers: headers(AGENT_TOKEN) })
      ).json()) as { backupProblem?: unknown };
      expect(agentBoot.backupProblem).toBeNull();
    } finally {
      core.close();
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "POST /api/backups returns a plain-language error instead of 'Internal server error' when backups folder is read-only",
    async () => {
      const dir = makeTempDir("b4work-srv-perm-");
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
      const backupsDir = getBackupsDir(dbPath) ?? "";
      mkdirSync(backupsDir, { recursive: true });
      chmodSync(backupsDir, 0o555);
      try {
        const res = await app.request("/api/backups", {
          method: "POST",
          headers: headers(),
          body: "{}",
        });
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: string; code: string };
        expect(body.code).toBe("STORAGE_ERROR");
        expect(body.error).toMatch(/can't write to the backups folder/i);
        expect(body.error).not.toBe("Internal server error");
      } finally {
        chmodSync(backupsDir, 0o755);
        core.close();
      }
    },
  );

  it("b4work status counts only valid regular backups (excluding pre-restore, pre-upgrade, and invalid/empty files)", async () => {
    const dir = makeTempDir("b4work-status-count-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      const validSnap = createSqliteBackup(core);
      const backupsDir = getBackupsDir(dbPath) ?? "";

      // Restore once to create a valid pre-restore copy, and also create a valid pre-upgrade copy
      await core.restoreBackup(join(backupsDir, validSnap.filename));
      createPreUpgradeBackup(core.conn.db, dbPath, new Date(2026, 11, 31, 23, 59, 57));
      // Add an empty 0-byte file and a non-SQLite invalid file (both newer timestamps!)
      writeFileSync(join(backupsDir, "b4work-2026-12-31-235958.sqlite"), "");
      writeFileSync(join(backupsDir, "b4work-2026-12-31-235959.sqlite"), "not-a-sqlite-file");
      writeFileSync(join(backupsDir, "b4work-2026-12-31-235959.sqlite.partial"), "partial");

      const lines: string[] = [];
      const cmds = appCommands(dbPath, (line) => lines.push(line));
      await cmds.status({ url: "http://127.0.0.1:1" });
      const backupLine = lines.find((l) => l.startsWith("Backups:"));
      expect(backupLine).toMatch(/^Backups: 1, the last one from /);
      // Must show validSnap's timestamp, NOT Dec 31 2026 from the pre-upgrade or invalid file!
      expect(backupLine).toContain(new Date(validSnap.createdAt).toLocaleString());

      // Remove the single valid regular backup -> status must say "none yet" even with safety + empty files!
      rmSync(join(backupsDir, validSnap.filename));
      const lines2: string[] = [];
      const cmds2 = appCommands(dbPath, (line) => lines2.push(line));
      await cmds2.status({ url: "http://127.0.0.1:1" });
      expect(lines2.find((l) => l.startsWith("Backups:"))).toBe("Backups: none yet");
    } finally {
      core.close();
    }
  });

  it("b4work doctor ignores empty/invalid files for freshness and reports invalid files, .partial leftovers, and backup errors", () => {
    const dir = makeTempDir("b4work-doctor-invalid-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    core.close();

    const backupsDir = getBackupsDir(dbPath) ?? "";
    mkdirSync(backupsDir, { recursive: true });
    writeFileSync(join(backupsDir, "b4work-2026-12-22-090000.sqlite"), "");
    writeFileSync(join(backupsDir, "b4work-2026-12-22-091600.sqlite"), "garbage");
    writeFileSync(join(backupsDir, "b4work-2026-12-22-092000.sqlite.partial"), "half");

    const report = inspectWorkspaceHealth(dbPath, new Date(2026, 11, 22, 10, 0, 0));
    const ageCheck = report.checks.find((c) => c.id === "backup_age");
    expect(ageCheck?.status).toBe("warn");
    expect(ageCheck?.detail).toMatch(/No valid backups found/i);

    const invalidCheck = report.checks.find((c) => c.id === "backup_invalid_files");
    expect(invalidCheck?.status).toBe("warn");
    expect(invalidCheck?.detail).toContain("1 empty 0-byte file");
    expect(invalidCheck?.detail).toContain("1 invalid non-SQLite file");
    expect(invalidCheck?.detail).toContain("1 unfinished .partial file");

    // Recording a corrupt DB failure adds a failing `backup_last_error` check
    recordBackupFailure(dbPath, {
      reason: "the database is damaged",
      message: "Could not save a backup because the database is damaged.",
      corrupt: true,
      at: new Date(2026, 11, 22, 10, 0, 0).toISOString(),
    });
    const corruptReport = inspectWorkspaceHealth(dbPath, new Date(2026, 11, 22, 10, 5, 0));
    expect(corruptReport.ok).toBe(false);
    expect(corruptReport.checks.find((c) => c.id === "backup_last_error")).toMatchObject({
      status: "fail",
      detail: "Could not save a backup because the database is damaged.",
    });
  });

  it("b4work doctor handles >200 MiB databases cleanly via CoW clone and read-only fallback, and rejects symlinked or oversized -wal sidecars", () => {
    const dir = makeTempDir("b4work-doctor-large-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      const sp = core.createSpace({ name: "Doctor Large", template: "project" });
      const item = core.createItem({
        spaceId: sp.space.id,
        title: "Large DB doctor item",
        description: "Indexed body",
      });
      core.createItemComment({ itemId: item.id, kind: "note", body: "Indexed comment" });
      core.createPage({ spaceId: sp.space.id, title: "Doctor Page", contentMd: "Page text" });
      createSqliteBackup(core);

      const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
      const dbHashBefore = sha(dbPath);
      const walHashBefore = sha(`${dbPath}-wal`);

      // 1. Over-threshold with CoW clone allowed -> passes cleanly without mutating DB or WAL
      const cowReport = inspectWorkspaceHealth(dbPath, new Date(), {
        copyThresholdBytes: 1024,
        allowCowClone: true,
      });
      expect(cowReport.ok).toBe(true);
      expect(cowReport.checks.find((c) => c.id === "fts5_items_fts")?.status).toBe("ok");
      expect(cowReport.checks.find((c) => c.id === "fts5_pages_fts")?.status).toBe("ok");
      expect(cowReport.checks.find((c) => c.id === "fts5_item_comments_fts")?.status).toBe("ok");
      expect(sha(dbPath)).toBe(dbHashBefore);
      expect(sha(`${dbPath}-wal`)).toBe(walHashBefore);

      // 2. Over-threshold forced into read-only fallback -> NEVER fails with SQLITE_READONLY!
      const roReport = inspectWorkspaceHealth(dbPath, new Date(), {
        copyThresholdBytes: 1024,
        allowCowClone: false,
      });
      expect(roReport.ok).toBe(true);
      for (const id of ["fts5_items_fts", "fts5_pages_fts", "fts5_item_comments_fts"] as const) {
        const check = roReport.checks.find((c) => c.id === id);
        expect(check?.status).toBe("ok");
        expect(check?.detail).toMatch(/deep checksum skipped in read-only mode/i);
      }
      expect(sha(dbPath)).toBe(dbHashBefore);
      expect(sha(`${dbPath}-wal`)).toBe(walHashBefore);
    } finally {
      core.close();
    }

    // 3. Rejects oversized -wal sidecar cleanly
    writeFileSync(`${dbPath}-wal`, Buffer.alloc(2048, 0x22));
    const oversized = inspectWorkspaceHealth(dbPath, new Date(), { maxWalBytes: 1024 });
    expect(oversized.ok).toBe(false);
    expect(oversized.checks.find((c) => c.id === "sqlite_integrity")?.detail).toMatch(
      /exceeds maximum allowed size/i,
    );
    rmSync(`${dbPath}-wal`, { force: true });

    // 4. Rejects symlinked -wal sidecar cleanly
    if (process.platform !== "win32") {
      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "secret", "utf8");
      symlinkSync(outside, `${dbPath}-wal`);
      const symlinked = inspectWorkspaceHealth(dbPath);
      expect(symlinked.ok).toBe(false);
      expect(symlinked.checks.find((c) => c.id === "sqlite_integrity")?.detail).toMatch(
        /symlink or non-regular SQLite sidecar/i,
      );
      rmSync(`${dbPath}-wal`, { force: true });
    }
  });

  it("snapshots live WAL databases consistently without copying -shm and falls back to raw DB+WAL copy only on genuine corruption", () => {
    const dir = makeTempDir("b4work-live-snap-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    const sha = (p: string) =>
      existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null;

    try {
      core.conn.db.exec("PRAGMA wal_autocheckpoint = 0;");
      const committed = core.createItem({ title: "Committed WAL task" });
      createSqliteBackup(core);

      // Hold an active uncommitted write transaction while inspecting & snapshotting
      core.conn.db.exec("BEGIN IMMEDIATE;");
      core.conn.db
        .prepare(
          `INSERT INTO items (id, space_id, list_id, title, created_at, updated_at)
           VALUES ('uncommitted-id', ?, ?, 'Uncommitted WAL task', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`,
        )
        .run(committed.spaceId, committed.listId);

      const dbHashBefore = sha(dbPath);
      const walHashBefore = sha(`${dbPath}-wal`);
      expect(walHashBefore).not.toBeNull();
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      // 1. Live snapshot via VACUUM INTO never copies -shm, sees committed WAL rows, excludes uncommitted tx,
      //    and never mutates a byte of dbPath or dbPath-wal.
      const snapPath = join(dir, "isolated-snap.sqlite");
      const snapRes = snapshotLiveSqliteDatabaseSync(dbPath, snapPath, {
        fallbackToRawCopyOnCorrupt: false,
      });
      expect(snapRes.usedRawFallback).toBe(false);
      expect(existsSync(`${snapPath}-shm`)).toBe(false);
      expect(existsSync(`${snapPath}-wal`)).toBe(false);

      const snapDb = new DatabaseSync(snapPath, { readOnly: true });
      try {
        const titles = (
          snapDb.prepare("SELECT title FROM items ORDER BY title").all() as Array<{ title: string }>
        ).map((r) => r.title);
        expect(titles).toEqual(["Committed WAL task"]);
      } finally {
        snapDb.close();
      }

      // 2. b4work doctor reports healthy on live WAL DB with active write tx without mutating live files
      const liveReport = inspectWorkspaceHealth(dbPath);
      expect(liveReport.ok).toBe(true);
      expect(liveReport.checks.find((c) => c.id === "sqlite_integrity")?.status).toBe("ok");
      expect(sha(dbPath)).toBe(dbHashBefore);
      expect(sha(`${dbPath}-wal`)).toBe(walHashBefore);

      core.conn.db.exec("ROLLBACK;");
    } finally {
      core.close();
    }

    // 3. Genuine corruption falls back to raw DB + WAL copy (NEVER copying -shm!) so doctor diagnoses it
    const corruptDir = makeTempDir("b4work-corrupt-snap-");
    const corruptDb = join(corruptDir, "state.sqlite");
    const cCore = new B4WorkCore(corruptDb);
    try {
      for (let i = 0; i < 60; i += 1) {
        cCore.createItem({ title: `Corrupt probe ${i} ${"payload ".repeat(25)}` });
      }
      corruptOpenTablePage(cCore, "items");
      // The live WAL handle already has an active `-shm` sidecar on disk; avoid overwriting it
      // directly (Windows locks memory-mapped `-shm` exclusively) and verify it is never copied.
      expect(existsSync(`${corruptDb}-shm`)).toBe(true);

      const inspected = prepareLiveSqliteInspection(corruptDb, {
        fallbackToRawCopyOnCorrupt: true,
        checkSourceIntegrity: true,
      });
      try {
        expect(inspected.usedRawFallback).toBe(true);
        expect(existsSync(`${inspected.targetPath}-shm`)).toBe(false);
      } finally {
        inspected.cleanup();
      }

      const doctorCorrupt = inspectWorkspaceHealth(corruptDb);
      expect(doctorCorrupt.ok).toBe(false);
      expect(doctorCorrupt.checks.find((c) => c.id === "sqlite_integrity")?.status).toBe("fail");

      // Without fallbackToRawCopyOnCorrupt (as used by --dry-run), corruption throws immediately!
      expect(() =>
        snapshotLiveSqliteDatabaseSync(corruptDb, join(corruptDir, "dryrun.sqlite"), {
          fallbackToRawCopyOnCorrupt: false,
        }),
      ).toThrow(/malformed|corrupt/i);
    } finally {
      cCore.close();
    }
  });
});
