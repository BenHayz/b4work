import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  classifyBackupError,
  clearBackupFailure,
  createPreUpgradeBackup,
  createSqliteBackup,
  ensureDailyBackup,
  ensureDailyBackupWithStatus,
  getBackupOffsiteStatus,
  getBackupsDir,
  listBackups,
  listPartialBackupFiles,
  prunePreRestoreBackups,
  readBackupStatus,
  recordBackupFailure,
  syncBackupsToOffsiteDir,
  verifyPartialBackupFile,
} from "../backup.ts";
import { B4WorkError } from "../errors.ts";
import { restoreSqliteBackup } from "../restore.ts";

/** Corrupts a B-tree page belonging to `tableName` inside an open WAL SQLite database. */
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

describe("Backup integrity, atomic creation, and failure surfacing (#173)", () => {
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

  it("writes backups atomically via .partial, cleans up on DB corruption, leaves no 0-byte file, and alerts immediately", async () => {
    const dir = makeTempDir("b4work-corrupt-bk-");
    const dbPath = join(dir, "state.sqlite");
    let now = new Date(2026, 11, 20, 9, 0, 0);
    const core = new B4WorkCore(dbPath, { clock: () => now });
    try {
      const page = core.createPage({
        title: "Notes",
        contentMd: "Initial body",
      });
      for (let i = 0; i < 40; i += 1) {
        core.updatePage(page.id, {
          contentMd: `Revision ${i} ${"payload ".repeat(40)}`,
        });
      }
      const goodBackup = createSqliteBackup(core);
      const backupsDir = getBackupsDir(dbPath) ?? "";

      // Corrupt page_revisions (not scanned by getBootstrap) 5 minutes after the good backup
      now = new Date(2026, 11, 20, 9, 5, 0);
      corruptOpenTablePage(core, "page_revisions");

      let caught: unknown = null;
      try {
        createSqliteBackup(core);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(B4WorkError);
      expect((caught as B4WorkError).code).toBe("DATABASE_CORRUPT");
      expect((caught as B4WorkError).message).toMatch(/database is damaged/i);
      expect((caught as B4WorkError).details).toMatchObject({
        corrupt: true,
        lastGoodBackup: {
          filename: goodBackup.filename,
          createdAt: goodBackup.createdAt,
        },
      });

      // ONLY the original valid backup remains — no 0-byte .sqlite and no .partial!
      const filesOnDisk = readdirSync(backupsDir);
      expect(filesOnDisk).toEqual([goodBackup.filename]);
      expect(listPartialBackupFiles(dbPath)).toEqual([]);

      // Failure is persisted in sidecar backup-status.json with corrupt = true
      const status = readBackupStatus(dbPath);
      expect(status?.corrupt).toBe(true);
      expect(existsSync(join(dir, "backup-status.json"))).toBe(true);

      // Even if daily_backup routine is disabled and only 5 minutes passed, corruption surfaces IMMEDIATELY
      core.updateRoutine("routine-daily-backup", { enabled: false });
      const boot = core.getBootstrap({ dateKey: "2026-12-20" });
      expect(boot.backupProblem).toMatchObject({
        corrupt: true,
        lastGoodBackup: {
          filename: goodBackup.filename,
          createdAt: goodBackup.createdAt,
        },
      });

      // Restoring the last good backup heals the DB and clears backup-status.json
      await restoreSqliteBackup({
        backupPath: join(backupsDir, goodBackup.filename),
        targetDbPath: dbPath,
      });
      expect(readBackupStatus(dbPath)).toBeNull();
      expect(existsSync(join(dir, "backup-status.json"))).toBe(false);
    } finally {
      core.close();
    }
  });

  it("rejects empty, non-SQLite, and corrupt-interior files in verifyPartialBackupFile and cleans up .partial on failure", () => {
    const dir = makeTempDir("b4work-partial-verify-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      const emptyFile = join(dir, "empty.sqlite.partial");
      writeFileSync(emptyFile, "");
      expect(() => verifyPartialBackupFile(emptyFile)).toThrow(/empty/i);

      const textFile = join(dir, "text.sqlite.partial");
      writeFileSync(textFile, "not a sqlite file at all".repeat(20));
      expect(() => verifyPartialBackupFile(textFile)).toThrow(/SQLite 3 header/i);

      const corruptHeaderFile = join(dir, "bad-pages.sqlite.partial");
      writeFileSync(
        corruptHeaderFile,
        Buffer.concat([Buffer.from("SQLite format 3\0", "ascii"), Buffer.alloc(4080, 0xff)]),
      );
      expect(() => verifyPartialBackupFile(corruptHeaderFile)).toThrow();

      // Simulate VACUUM INTO creating a 0-byte .partial file and throwing ENOSPC
      const backupsDir = getBackupsDir(dbPath) ?? "";
      mkdirSync(backupsDir, { recursive: true });
      const origExec = core.conn.db.exec.bind(core.conn.db);
      core.conn.db.exec = ((sql: string) => {
        const match = /VACUUM INTO '([^']+)'/.exec(sql);
        if (match?.[1]) {
          writeFileSync(match[1], "");
          const diskFull = Object.assign(new Error("database or disk is full"), { errcode: 13 });
          throw diskFull;
        }
        return origExec(sql);
      }) as typeof core.conn.db.exec;

      expect(() => createSqliteBackup(core)).toThrow(/the disk is full/i);
      expect(readdirSync(backupsDir)).toEqual([]);
      expect(readBackupStatus(dbPath)).toMatchObject({
        corrupt: false,
        lastReason: "the disk is full",
      });

      // Restore exec, leave a stale .partial (>1h old) and a fresh .partial (<1h old), then back up
      core.conn.db.exec = origExec;
      const stalePartial = join(backupsDir, "b4work-2026-12-19-080000.sqlite.partial");
      const freshPartial = join(backupsDir, "b4work-2026-12-20-085500.sqlite.partial");
      writeFileSync(stalePartial, "stale");
      writeFileSync(freshPartial, "fresh");
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      utimesSync(stalePartial, twoHoursAgo, twoHoursAgo);

      const good = createSqliteBackup(core);
      expect(good.sizeBytes).toBeGreaterThan(0);
      expect(existsSync(stalePartial)).toBe(false);
      expect(existsSync(freshPartial)).toBe(true);
      expect(listBackups(dbPath).map((b) => b.filename)).toEqual([good.filename]);
      expect(listPartialBackupFiles(dbPath)).toEqual(["b4work-2026-12-20-085500.sqlite.partial"]);
      expect(readBackupStatus(dbPath)).toBeNull();
    } finally {
      core.close();
    }
  });

  it("ignores pre-existing 0-byte and non-SQLite files in daily checks, retention pruning, pre-restore pruning, and offsite copy", async () => {
    const dir = makeTempDir("b4work-invalid-files-");
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, "state.sqlite");
    const offsiteDir = join(dir, "offsite");
    let now = new Date(2026, 10, 1, 9, 0, 0); // 2026-11-01
    const core = new B4WorkCore(dbPath, { clock: () => now });
    try {
      const firstGood = createSqliteBackup(core);
      const backupsDir = getBackupsDir(dbPath) ?? "";

      // Create a pre-restore copy on Nov 1
      const preRestore = "b4work-pre-restore-2026-11-01-100000.sqlite";
      writeFileSync(
        join(backupsDir, preRestore),
        Buffer.concat([Buffer.from("SQLite format 3\0", "ascii"), Buffer.alloc(128, 0)]),
      );

      // Plant 15 days of 0-byte files + 1 non-SQLite file (including one for "today" = Nov 20)
      for (let d = 2; d <= 16; d += 1) {
        const dd = String(d).padStart(2, "0");
        writeFileSync(join(backupsDir, `b4work-2026-11-${dd}-090000.sqlite`), "");
      }
      const todayEmpty = "b4work-2026-11-20-080000.sqlite";
      const todayBad = "b4work-2026-11-20-080500.sqlite";
      writeFileSync(join(backupsDir, todayEmpty), "");
      writeFileSync(join(backupsDir, todayBad), "not-sqlite-garbage");

      const listed = listBackups(dbPath);
      expect(listed.find((b) => b.filename === todayEmpty)?.invalidReason).toBe("empty");
      expect(listed.find((b) => b.filename === todayBad)?.invalidReason).toBe("invalid");
      expect(listed.find((b) => b.filename === firstGood.filename)?.invalidReason).toBeUndefined();

      // Advance to Nov 20: ensureDailyBackup MUST NOT be fooled by todayEmpty or todayBad!
      now = new Date(2026, 10, 20, 9, 0, 0);
      const ensured = ensureDailyBackupWithStatus(core);
      expect(ensured?.created).toBe(true);
      expect(ensured?.backup.filename).not.toBe(todayEmpty);
      expect(ensured?.backup.filename).not.toBe(todayBad);
      expect(ensured?.backup.sizeBytes).toBeGreaterThan(100);

      // 15 days of 0-byte files MUST NOT have pushed out firstGood or preRestore!
      expect(existsSync(join(backupsDir, firstGood.filename))).toBe(true);
      expect(existsSync(join(backupsDir, preRestore))).toBe(true);
      expect(prunePreRestoreBackups(dbPath, backupsDir)).toEqual([]);

      // Running ensureDailyBackup again today DOES recognize the valid backup created just now
      const ensuredAgain = ensureDailyBackupWithStatus(core);
      expect(ensuredAgain?.created).toBe(false);
      expect(ensuredAgain?.backup.filename).toBe(ensured?.backup.filename);
      expect(ensureDailyBackup(core)?.filename).toBe(ensured?.backup.filename);

      // Off-site sync ignores 0-byte & non-SQLite files and never copies them or counts them
      core.setBackupOffsiteConfig({ dir: offsiteDir, autoCopy: true });
      const sync = await syncBackupsToOffsiteDir(core);
      expect(sync.copied).toContain(firstGood.filename);
      expect(sync.copied).toContain(ensured?.backup.filename);
      expect(sync.copied).not.toContain(todayEmpty);
      expect(sync.copied).not.toContain(todayBad);
      expect(sync.failed.some((f) => f.filename === todayEmpty || f.filename === todayBad)).toBe(
        false,
      );
      expect(existsSync(join(offsiteDir, todayEmpty))).toBe(false);
      expect(existsSync(join(offsiteDir, todayBad))).toBe(false);

      const offsiteStatus = getBackupOffsiteStatus(core);
      expect(offsiteStatus.totalLocalCount).toBe(3); // firstGood + ensured + preRestore
    } finally {
      core.close();
    }
  });

  it("daily backup routine says 'Saved <filename>' only when written and 'Already backed up today' otherwise", async () => {
    const dir = makeTempDir("b4work-routine-honest-");
    const dbPath = join(dir, "state.sqlite");
    let now = new Date(2026, 11, 22, 8, 0, 0);
    const core = new B4WorkCore(dbPath, { clock: () => now });
    try {
      const backupsDir = getBackupsDir(dbPath) ?? "";
      mkdirSync(backupsDir, { recursive: true });
      // Plant a 0-byte file for today: routine MUST still create a real backup and say "Saved ..."
      writeFileSync(join(backupsDir, "b4work-2026-12-22-070000.sqlite"), "");

      const first = await core.runRoutine("routine-daily-backup", { manual: false });
      expect(first.run.status).toBe("ok");
      expect(first.run.summary).toMatch(/^Saved b4work-2026-12-22-080000\.sqlite$/);

      // 16 minutes later: valid backup already exists today -> must say "Already backed up today"
      now = new Date(2026, 11, 22, 8, 16, 0);
      const second = await core.runRoutine("routine-daily-backup", { manual: false });
      expect(second.run.status).toBe("ok");
      expect(second.run.summary).toBe("Already backed up today");

      // Manual run writes a new backup and says "Saved <filename>"
      now = new Date(2026, 11, 22, 8, 20, 0);
      const manual = await core.runRoutine("routine-daily-backup", { manual: true });
      expect(manual.run.status).toBe("ok");
      expect(manual.run.summary).toMatch(/^Saved b4work-2026-12-22-082000\.sqlite$/);
    } finally {
      core.close();
    }
  });

  it("surfaces non-corrupt backupProblem in bootstrap only after >24h without a valid backup, then clears on success", () => {
    const dir = makeTempDir("b4work-bk-problem-");
    const dbPath = join(dir, "state.sqlite");
    let now = new Date(2026, 11, 20, 9, 0, 0);
    const core = new B4WorkCore(dbPath, { clock: () => now });
    try {
      const fridayBackup = createSqliteBackup(core);

      // 2 hours later: failure recorded -> still < 24h since last valid backup, so stay quiet
      now = new Date(2026, 11, 20, 11, 0, 0);
      recordBackupFailure(dbPath, {
        reason: "the disk is full",
        message: "Could not save the backup: the disk is full.",
        corrupt: false,
        at: now.toISOString(),
      });
      expect(core.getBootstrap({ dateKey: "2026-12-20" }).backupProblem).toBeNull();

      // 25 hours after last valid backup -> backupProblem appears with plain reason & since
      now = new Date(2026, 11, 21, 10, 0, 0);
      expect(core.getBootstrap({ dateKey: "2026-12-21" }).backupProblem).toEqual({
        since: fridayBackup.createdAt,
        message: "the disk is full",
        corrupt: false,
        lastGoodBackup: {
          filename: fridayBackup.filename,
          createdAt: fridayBackup.createdAt,
        },
      });

      // Succeeding clears the failure immediately
      createSqliteBackup(core);
      expect(core.getBootstrap({ dateKey: "2026-12-21" }).backupProblem).toBeNull();
    } finally {
      core.close();
    }
  });

  it("createPreUpgradeBackup writes atomically via .partial and leaves no broken file on failure", () => {
    const dir = makeTempDir("b4work-pre-upgrade-atomic-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      const backupsDir = getBackupsDir(dbPath) ?? "";
      mkdirSync(backupsDir, { recursive: true });

      // Simulate VACUUM INTO writing a 0-byte .partial file and throwing
      const origExec = core.conn.db.exec.bind(core.conn.db);
      let sawPartialTarget = false;
      core.conn.db.exec = ((sql: string) => {
        const match = /VACUUM INTO '([^']+)'/.exec(sql);
        if (match?.[1]) {
          sawPartialTarget = match[1].endsWith(".sqlite.partial");
          writeFileSync(match[1], "");
          throw new Error("simulated failure");
        }
        return origExec(sql);
      }) as typeof core.conn.db.exec;

      expect(() => createPreUpgradeBackup(core.conn.db, dbPath)).toThrow(/simulated failure/);
      expect(sawPartialTarget).toBe(true);
      expect(readdirSync(backupsDir)).toEqual([]);

      // When VACUUM INTO succeeds, the verified pre-upgrade backup is published cleanly
      core.conn.db.exec = origExec;
      const saved = createPreUpgradeBackup(core.conn.db, dbPath);
      expect(saved).toMatch(/b4work-before-upgrade-.*\.sqlite$/);
      expect(listPartialBackupFiles(dbPath)).toEqual([]);
      expect(listBackups(dbPath).filter((b) => !b.invalidReason)).toHaveLength(1);
    } finally {
      core.close();
    }
  });

  it("maps SQLite and OS error codes to plain-language backup reasons", () => {
    expect(classifyBackupError(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))).toEqual({
      reason: "the disk is full",
      message: "Could not save the backup: the disk is full.",
      corrupt: false,
      code: "STORAGE_ERROR",
    });
    expect(
      classifyBackupError(Object.assign(new Error("disk full"), { errcode: 13 })),
    ).toMatchObject({ reason: "the disk is full", corrupt: false, code: "STORAGE_ERROR" });
    expect(
      classifyBackupError(Object.assign(new Error("denied"), { code: "EACCES" })),
    ).toMatchObject({
      reason: "B4Work can't write to the backups folder",
      corrupt: false,
      code: "STORAGE_ERROR",
    });
    expect(
      classifyBackupError(
        Object.assign(new Error("database disk image is malformed"), { errcode: 11 }),
      ),
    ).toMatchObject({
      reason: "the database is damaged",
      corrupt: true,
      code: "DATABASE_CORRUPT",
    });
    expect(
      classifyBackupError(new Error("PRAGMA quick_check failed: row 1 missing from index")),
    ).toMatchObject({
      reason: "the database is damaged",
      corrupt: true,
      code: "DATABASE_CORRUPT",
    });
    expect(classifyBackupError(Object.assign(new Error("locked"), { errcode: 5 }))).toMatchObject({
      reason: "the database is busy right now",
      corrupt: false,
      code: "STORAGE_ERROR",
    });
    clearBackupFailure(":memory:");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports permission errors cleanly and leaves no .partial when backups folder is read-only",
    () => {
      const dir = makeTempDir("b4work-bk-perm-");
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      const backupsDir = getBackupsDir(dbPath) ?? "";
      mkdirSync(backupsDir, { recursive: true });
      chmodSync(backupsDir, 0o555);
      try {
        expect(() => createSqliteBackup(core)).toThrow(/can't write to the backups folder/i);
        expect(readdirSync(backupsDir)).toEqual([]);
        expect(readBackupStatus(dbPath)?.corrupt).toBe(false);
      } finally {
        chmodSync(backupsDir, 0o755);
        core.close();
      }
    },
  );
});
