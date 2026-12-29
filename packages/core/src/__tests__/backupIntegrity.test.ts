import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  verifySqliteBackup,
} from "../backup.ts";
import { B4WorkError } from "../errors.ts";
import { restoreSqliteBackup } from "../restore.ts";
import { prepareIsolatedSqliteInspection } from "../sqliteVerify.ts";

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

      // Restoring the last good backup while `core` is open heals the DB and clears backup-status.json
      await restoreSqliteBackup({
        backupPath: join(backupsDir, goodBackup.filename),
        targetDbPath: dbPath,
        isOpen: true,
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

  it("verifies backups larger than the 200 MiB threshold cleanly via CoW clone and read-only fallback without SQLITE_READONLY", () => {
    const dir = makeTempDir("b4work-large-verify-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      const sp = core.createSpace({ name: "Large DB", template: "project" });
      const item = core.createItem({
        spaceId: sp.space.id,
        title: "Indexed large item",
        description: "Searchable description",
      });
      core.createItemComment({ itemId: item.id, kind: "note", body: "Indexed comment" });
      core.createPage({
        spaceId: sp.space.id,
        title: "Indexed page",
        contentMd: "Searchable page body",
      });
      const snap = createSqliteBackup(core);
      const snapPath = join(getBackupsDir(dbPath) ?? "", snap.filename);
      expect(snap.sizeBytes).toBeGreaterThan(1024);

      // 1. Over-threshold with CoW clone allowed (uses CoW on APFS/Btrfs/XFS, or read-only fallback on non-CoW FS)
      const cowInspect = prepareIsolatedSqliteInspection(snapPath, {
        copyThresholdBytes: 1024,
        allowCowClone: true,
      });
      const supportsCow = cowInspect.usedCowClone;
      cowInspect.cleanup();

      const cowReport = verifySqliteBackup(snapPath, {
        copyThresholdBytes: 1024,
        allowCowClone: true,
      });
      expect(cowReport.ok).toBe(true);
      expect(cowReport.integrityOk).toBe(true);
      expect(cowReport.foreignKeysOk).toBe(true);
      expect(cowReport.fts5Ok).toBe(true);
      expect(cowReport.counts.items).toBe(1);
      expect(cowReport.counts.pages).toBe(1);
      if (supportsCow) {
        expect(cowReport.fts5DeepCheckSkipped).toBeUndefined();
      } else {
        expect(cowReport.fts5DeepCheckSkipped).toBe(true);
      }

      // 2. Over-threshold forced into read-only fallback (never runs FTS5 INSERT integrity-check!)
      const roReport = verifySqliteBackup(snapPath, {
        copyThresholdBytes: 1024,
        allowCowClone: false,
      });
      expect(roReport.ok).toBe(true);
      expect(roReport.integrityOk).toBe(true);
      expect(roReport.foreignKeysOk).toBe(true);
      expect(roReport.fts5Ok).toBe(true);
      expect(roReport.fts5DeepCheckSkipped).toBe(true);
      expect(roReport.errors).toEqual([]);
      expect(roReport.counts.items).toBe(1);

      // 3. FTS5 row-count drift is still detected even in read-only fallback mode
      const driftedPath = join(dir, "b4work-2026-12-28-120000.sqlite");
      const raw = new DatabaseSync(snapPath);
      try {
        raw.exec(`VACUUM INTO '${driftedPath.replaceAll("'", "''")}';`);
      } finally {
        raw.close();
      }
      const driftedDb = new DatabaseSync(driftedPath);
      try {
        driftedDb.exec("PRAGMA foreign_keys = OFF; DROP TRIGGER items_ad; DELETE FROM items;");
      } finally {
        driftedDb.close();
      }
      const driftedRo = verifySqliteBackup(driftedPath, {
        copyThresholdBytes: 1024,
        allowCowClone: false,
      });
      expect(driftedRo.ok).toBe(false);
      expect(driftedRo.fts5Ok).toBe(false);
      expect(driftedRo.errors.some((e) => /row count mismatch/i.test(e))).toBe(true);

      // 4. When CoW clone is supported, over-threshold verification runs FULL FTS5 integrity-check
      //    and catches same-row-count text drift that read-only mode skips!
      if (supportsCow) {
        const textDriftPath = join(dir, "b4work-2026-12-28-120001.sqlite");
        const raw2 = new DatabaseSync(snapPath);
        try {
          raw2.exec(`VACUUM INTO '${textDriftPath.replaceAll("'", "''")}';`);
        } finally {
          raw2.close();
        }
        const textDriftDb = new DatabaseSync(textDriftPath);
        try {
          textDriftDb.exec(
            "DROP TRIGGER items_au; UPDATE items SET title = 'Changed without updating FTS5';",
          );
        } finally {
          textDriftDb.close();
        }
        const driftedCow = verifySqliteBackup(textDriftPath, {
          copyThresholdBytes: 1024,
          allowCowClone: true,
        });
        expect(driftedCow.ok).toBe(false);
        expect(driftedCow.fts5Ok).toBe(false);
        expect(driftedCow.fts5DeepCheckSkipped).toBeUndefined();
      }
    } finally {
      core.close();
    }
  });

  it("ignores external -wal/-shm sidecars on standalone backups and rejects symlinked or oversized sidecars when includeSidecars is enabled", () => {
    const dir = makeTempDir("b4work-sidecar-safe-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    try {
      core.createItem({ title: "Standalone snapshot item" });
      const snap = createSqliteBackup(core);
      const snapPath = join(getBackupsDir(dbPath) ?? "", snap.filename);

      // Plant a corrupt/rogue -wal next to the standalone backup: standalone verification ignores it!
      writeFileSync(`${snapPath}-wal`, "corrupt-external-wal-bytes".repeat(20));
      const standaloneReport = verifySqliteBackup(snapPath);
      expect(standaloneReport.ok).toBe(true);
      expect(standaloneReport.counts.items).toBe(1);
      rmSync(`${snapPath}-wal`, { force: true });

      // Plant a symlinked -wal next to the standalone backup: ignored for standalone verification,
      // REJECTED when includeSidecars: true!
      if (process.platform !== "win32") {
        const outsideSecret = join(dir, "outside-secret.txt");
        writeFileSync(outsideSecret, "secret-data", "utf8");
        symlinkSync(outsideSecret, `${snapPath}-wal`);

        expect(verifySqliteBackup(snapPath).ok).toBe(true);
        const withSymlinkSidecar = verifySqliteBackup(snapPath, { includeSidecars: true });
        expect(withSymlinkSidecar.ok).toBe(false);
        expect(withSymlinkSidecar.errors[0]).toMatch(/symlink or non-regular SQLite sidecar/i);
        rmSync(`${snapPath}-wal`, { force: true });
      }

      // Oversized -wal sidecar is rejected when includeSidecars: true
      writeFileSync(`${snapPath}-wal`, Buffer.alloc(2048, 0x11));
      const oversizedReport = verifySqliteBackup(snapPath, {
        includeSidecars: true,
        maxWalBytes: 1024,
      });
      expect(oversizedReport.ok).toBe(false);
      expect(oversizedReport.errors[0]).toMatch(/exceeds maximum allowed size/i);
    } finally {
      core.close();
    }
  });
});
