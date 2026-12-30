import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  buildWorkspaceJsonExport,
  createSqliteBackup,
  findBackup,
  getBackupOffsiteStatus,
  listBackups,
  syncBackupsToOffsiteDir,
} from "../backup.ts";
import { addEmail, getEmailSettings, takeEmailAgentStarts, updateEmailSettings } from "../email.ts";
import { addFile, findFile } from "../files.ts";
import {
  clearPendingEmailAgentStarts,
  overwriteDatabase,
  replaceDatabaseFile,
  restoreSqliteBackup,
  setAsideCurrentData,
} from "../restore.ts";
import { takeReply } from "../t3.ts";
import { getT3Settings, updateT3Settings } from "../t3Settings.ts";

describe("Restoring a backup", () => {
  let dir: string;
  let dbPath: string;
  let backupsDir: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-restore-test-"));
    dbPath = join(dir, "data", "state.sqlite");
    backupsDir = join(dir, "data", "backups");
    core = new B4WorkCore(dbPath);
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  function backUp(): string {
    return join(backupsDir, createSqliteBackup(core).filename);
  }

  function titles(from: B4WorkCore = core): string[] {
    return from
      .listItems()
      .map((i) => i.title)
      .sort();
  }

  it("goes back to the backup while the database is open", async () => {
    const paint = core.createItem({ title: "Paint the fence" });
    const backup = backUp();
    core.updateItem(paint.id, { title: "Paint the shed" });
    core.createItem({ title: "Buy a ladder" });
    const otherProgram = new B4WorkCore(dbPath);

    await core.restoreBackup(backup);

    try {
      expect(titles()).toEqual(["Paint the fence"]);
      expect(core.search("fence").map((r) => r.title)).toEqual(["Paint the fence"]);
      expect(core.search("ladder")).toEqual([]);
      // Such as an agent's MCP server that started before the daemon did
      expect(titles(otherProgram)).toEqual(["Paint the fence"]);
      otherProgram.createItem({ title: "Sand the gate" });
      expect(titles()).toEqual(["Paint the fence", "Sand the gate"]);
    } finally {
      otherProgram.close();
    }
  });

  it("saves what it replaces, so a restore can be taken back", async () => {
    const backup = backUp();
    core.createItem({ title: "Buy a ladder" });

    const { preRestoreBackupPath } = await core.restoreBackup(backup);
    expect(titles()).toEqual([]);
    expect(core.getLastRestore()).toEqual({
      at: expect.any(String),
      backupFilename: listBackups(dbPath).find((b) => backup.endsWith(b.filename))?.filename,
      safetyCopyFilename: expect.stringMatching(/^b4work-pre-restore-/),
    });

    await core.restoreBackup(preRestoreBackupPath ?? "");
    expect(titles()).toEqual(["Buy a ladder"]);
  });

  it("notes the restore in the history, and later changes are still announced", async () => {
    const seed = core.createItem({ title: "Seed" });
    core.deleteItem(seed.id);
    const backup = backUp();
    for (let i = 0; i < 5; i += 1) core.createItem({ title: `Errand ${i}` });
    const announced: string[] = [];
    core.onEvent((event) => announced.push(event.summary));

    await core.restoreBackup(backup);
    core.createItem({ title: "Water the plants" });

    expect(core.listEvents({ limit: 2 }).map((e) => e.action)).toEqual([
      "item.created",
      "backup.restored",
    ]);
    expect(core.listEvents({ limit: 2 })[1]?.undoable).toBe(false);
    expect(announced).toEqual([expect.stringContaining("Water the plants")]);
  });

  it("keeps this computer's folders, not the ones in the backup", async () => {
    core.setBackupOffsiteConfig({ dir: join(dir, "old-drive") });
    core.setVaultMirrorDir(join(dir, "old-notes"));
    const backup = backUp();
    core.setBackupOffsiteConfig({ dir: join(dir, "new-drive"), autoCopy: false });
    core.setVaultMirrorDir(null);
    const folder = core.getBackupOffsiteConfig();

    await core.restoreBackup(backup);

    expect(core.getBackupOffsiteConfig()).toEqual(folder);
    expect(core.getVaultMirrorDir()).toBeNull();
    expect(Object.keys(buildWorkspaceJsonExport(core).appState)).not.toContain("last_restore");
  });

  it("keeps the mailbox in use, because the saved password is for that one", async () => {
    const mailbox = { enabled: true, approvedSenders: ["alex@example.com"] };
    updateEmailSettings(core, { ...mailbox, address: "old@example.com" });
    const backup = backUp();
    const inUse = updateEmailSettings(core, {
      address: "tasks@example.com",
      host: "imap.example.com",
      authServer: "mx.example.com",
    });

    await core.restoreBackup(backup);

    expect(getEmailSettings(core)).toEqual(inUse);
  });

  it("sends nothing to agents that they may have got since", async () => {
    updateT3Settings(core, { enabled: true });
    const { id: itemId } = core.createItem({ title: "Paint the fence" });
    const inChat = { actor: { type: "agent", id: "claude-code" }, threadId: "t3:chat-1" } as const;
    core.askHuman({ itemId, question: "Which color?" }, inChat);
    core.replyToItem({ itemId, body: "Blue", handback: "agent" });
    const backup = backUp();
    expect(takeReply(core)).toMatchObject({ body: "Blue" });

    await core.restoreBackup(backup);

    expect(core.getItem(itemId)?.waitingOn).toBe("agent");
    expect(takeReply(core)).toBeNull();
  });

  it("restores a backup that is only in the folder for copies, as on a new computer", async () => {
    const drive = join(dir, "drive");
    core.createItem({ title: "Paint the fence" });
    const { filename } = createSqliteBackup(core);
    const saved = core.setBackupOffsiteConfig({ dir: drive, computerName: "Alex's old laptop" });
    await syncBackupsToOffsiteDir(core);
    core.close();
    rmSync(join(dir, "data"), { recursive: true });

    core = new B4WorkCore(dbPath);
    core.setBackupOffsiteConfig({ dir: drive, computerName: "Alex's new laptop" });
    expect(getBackupOffsiteStatus(core).onlyOffsite.map((b) => b.filename)).toEqual([filename]);
    const found = findBackup(core, filename);
    expect(found).toBe(
      join(core.getBackupOffsiteConfig().dir ?? "", saved.computerName ?? "", filename),
    );

    await core.restoreBackup(found ?? "");
    expect(titles()).toEqual(["Paint the fence"]);
  });

  it("brings the files in the texts along, and says which ones it can't read", async () => {
    const drive = join(dir, "drive");
    const add = (text: string) =>
      addFile(core, { name: `${text}.txt`, content: new TextEncoder().encode(text) }).address;
    const plan = add("plan");
    core.createItem({ title: "Paint the fence", description: `[plan.txt](${plan})` });
    const { filename } = createSqliteBackup(core);
    const saved = core.setBackupOffsiteConfig({ dir: drive, computerName: "Alex's old laptop" });
    expect(getBackupOffsiteStatus(core)).toMatchObject({ totalFiles: 1, syncedFiles: 0 });
    expect(await syncBackupsToOffsiteDir(core)).toMatchObject({ copiedFiles: 1, failed: [] });
    // Added after the backup, so the backup needs no copy of it, but a file is never in the way
    const later = add("later");
    expect(await syncBackupsToOffsiteDir(core)).toMatchObject({ copied: [], copiedFiles: 1 });
    expect(getBackupOffsiteStatus(core)).toMatchObject({ totalFiles: 2, syncedFiles: 2 });

    core.close();
    rmSync(join(dir, "data"), { recursive: true });
    core = new B4WorkCore(dbPath);
    expect(findFile(core.filesDir, plan)).toBeNull();
    const damaged = readdirSync(join(drive, "files")).find((name) =>
      later.includes(name.slice(0, 32)),
    );
    writeFileSync(join(drive, "files", damaged ?? ""), "Later");

    const result = await core.restoreBackup(join(drive, saved.computerName ?? "", filename));
    expect(result).toMatchObject({ copiedFiles: 1, failedFiles: 1 });
    expect(core.getLastRestore()?.failedFiles).toBe(1);
    expect(readFileSync(findFile(core.filesDir, plan) ?? "", "utf8")).toBe("plan");
    expect(findFile(core.filesDir, later)).toBeNull();
  });

  it("changes nothing when the backup can't be used", async () => {
    core.createItem({ title: "Paint the fence" });
    const damaged = backUp();
    const size = statSync(damaged).size;
    const file = openSync(damaged, "r+");
    writeSync(file, Buffer.alloc(size - 8192, 7), 0, size - 8192, 8192);
    closeSync(file);
    await expect(core.restoreBackup(damaged)).rejects.toThrow(/verification failed/);

    const newer = backUp();
    const db = new DatabaseSync(newer);
    db.exec("INSERT INTO schema_migrations VALUES ('core', 9999, 'later', '2030-01-01')");
    db.close();
    await expect(core.restoreBackup(newer)).rejects.toThrow(/newer than this B4Work/);

    const newerModule = backUp();
    const dbMod = new DatabaseSync(newerModule);
    dbMod.exec("INSERT INTO schema_migrations VALUES ('habits', 2, 'later_habits', '2030-01-01')");
    dbMod.close();
    await expect(core.restoreBackup(newerModule)).rejects.toThrow(
      /Database schema \(habits:2\) is newer than this B4Work version \(supports up to habits:1\)/,
    );

    const unknownModule = backUp();
    const dbUnk = new DatabaseSync(unknownModule);
    dbUnk.exec(
      "INSERT INTO schema_migrations VALUES ('future_module', 1, 'future_table', '2030-01-01')",
    );
    dbUnk.close();
    await expect(core.restoreBackup(unknownModule)).rejects.toThrow(
      /Database schema \(future_module:1\) is newer than this B4Work version \(unknown module "future_module"\)/,
    );

    expect(titles()).toEqual(["Paint the fence"]);
    expect(core.getLastRestore()).toBeNull();
    expect(listBackups(dbPath).some((b) => b.filename.includes("pre-restore"))).toBe(false);
  });

  it("changes nothing when another program is writing", async () => {
    const backup = backUp();
    core.createItem({ title: "Paint the fence" });
    const otherProgram = new DatabaseSync(dbPath);
    otherProgram.exec("BEGIN IMMEDIATE");
    try {
      await expect(core.restoreBackup(backup)).rejects.toThrow(/nothing was changed. Try again/);
    } finally {
      otherProgram.exec("ROLLBACK");
      otherProgram.close();
    }
    expect(titles()).toEqual(["Paint the fence"]);

    await core.restoreBackup(backup);
    expect(titles()).toEqual([]);
  });

  it("refuses a second restore until the first is done", async () => {
    const backup = backUp();
    const first = core.restoreBackup(backup);
    await expect(core.restoreBackup(backup)).rejects.toThrow(/already being restored/);
    await first;
  });

  it("repairs a database with damaged parts while it is open", async () => {
    for (let i = 0; i < 200; i += 1) core.createItem({ title: `Errand ${i} ${"x".repeat(200)}` });
    const backup = backUp();
    core.conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const size = statSync(dbPath).size;
    const file = openSync(dbPath, "r+");
    writeSync(file, Buffer.alloc(size - 8192, 7), 0, size - 8192, 8192);
    closeSync(file);

    const { preRestoreBackupPath } = await core.restoreBackup(backup);

    expect(titles()).toHaveLength(200);
    expect(core.conn.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(preRestoreBackupPath).toMatch(/b4work-pre-restore-corrupt-/);
  });

  it("writes a new file when the old one is missing or no longer a database", async () => {
    core.createItem({ title: "Paint the fence" });
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const backup = join(elsewhere, "from-a-friend.sqlite");
    renameSync(backUp(), backup);

    const fresh = join(dir, "fresh", "state.sqlite");
    const { preRestoreBackupPath } = await restoreSqliteBackup({
      backupPath: backup,
      targetDbPath: fresh,
    });
    expect(preRestoreBackupPath).toBeNull();

    core.close();
    writeFileSync(dbPath, "not a database");
    writeFileSync(`${dbPath}-wal`, "left over");
    await expect(
      restoreSqliteBackup({ backupPath: backup, targetDbPath: dbPath, isOpen: true }),
    ).rejects.toThrow(/Stop B4Work/);
    await restoreSqliteBackup({ backupPath: backup, targetDbPath: dbPath });
    expect(existsSync(`${dbPath}-wal`)).toBe(false);

    core = new B4WorkCore(dbPath);
    const freshCore = new B4WorkCore(fresh);
    try {
      expect(titles()).toEqual(["Paint the fence"]);
      expect(titles(freshCore)).toEqual(["Paint the fence"]);
    } finally {
      freshCore.close();
    }
  });

  it("reports computer-local features that did not come along, omitting any already configured on this computer", async () => {
    const oldMirror = join(dir, "old-mirror");
    const oldDrive = join(dir, "old-drive");
    mkdirSync(oldMirror, { recursive: true });
    mkdirSync(oldDrive, { recursive: true });

    updateEmailSettings(core, {
      enabled: true,
      address: "tasks@example.com",
      approvedSenders: ["alex@example.com"],
    });
    updateT3Settings(core, { enabled: true });
    core.setVaultMirrorDir(oldMirror);
    core.setBackupOffsiteConfig({
      dir: oldDrive,
      autoCopy: true,
      computerName: "Alex's old laptop",
    });
    core.createItem({ title: "From old computer" });
    const backup = backUp();

    // New computer with NONE of those features configured -> reports all four!
    const newComputerDir = join(dir, "new-computer");
    const newCore = new B4WorkCore(join(newComputerDir, "state.sqlite"));
    try {
      const resultAll = await newCore.restoreBackup(backup, {
        backupComputerName: "Alex's old laptop",
      });
      expect(resultAll.notBroughtAlong).toEqual(["email", "t3", "mirror", "backup_copies"]);
      expect(newCore.getLastRestore()).toMatchObject({
        backupComputerName: "Alex's old laptop",
        notBroughtAlong: ["email", "t3", "mirror", "backup_copies"],
      });
    } finally {
      newCore.close();
    }

    // Second new computer that ALREADY has backup copies configured -> omits backup_copies, reports Email, T3, Mirror!
    const partialDir = join(dir, "partial-computer");
    const localDriveRaw = join(dir, "new-drive");
    mkdirSync(localDriveRaw, { recursive: true });
    const localDrive = realpathSync(localDriveRaw);
    const partialCore = new B4WorkCore(join(partialDir, "state.sqlite"));
    try {
      partialCore.setBackupOffsiteConfig({
        dir: localDrive,
        autoCopy: true,
        computerName: "Alex's new laptop",
      });
      const resultPartial = await partialCore.restoreBackup(backup, {
        backupComputerName: "Alex's old laptop",
      });
      expect(resultPartial.notBroughtAlong).toEqual(["email", "t3", "mirror"]);
      expect(partialCore.getLastRestore()?.notBroughtAlong).toEqual(["email", "t3", "mirror"]);
      // Keeps this computer's own backup copies setting
      expect(partialCore.getBackupOffsiteConfig().dir).toBe(localDrive);
    } finally {
      partialCore.close();
    }
  });

  it("restores Computer A's backup from a shared folder on Computer B even with same-second filenames, bringing files and reporting unconfigured features", async () => {
    const sharedDirRaw = join(dir, "shared-drive");
    mkdirSync(sharedDirRaw, { recursive: true });
    const sharedDir = realpathSync(sharedDirRaw);
    const sameSecond = new Date("2026-12-25T21:29:35.000Z");

    const coreA = new B4WorkCore(join(dir, "comp-a", "state.sqlite"), { clock: () => sameSecond });
    const coreB = new B4WorkCore(join(dir, "comp-b", "state.sqlite"), { clock: () => sameSecond });
    try {
      const photo = addFile(coreA, {
        name: "sketch.txt",
        content: new TextEncoder().encode("sketch-bytes"),
      }).address;
      coreA.createItem({ title: "Ship release", description: `[sketch.txt](${photo})` });
      updateEmailSettings(coreA, {
        enabled: true,
        address: "tasks@example.com",
        approvedSenders: ["alex@example.com"],
      });
      updateT3Settings(coreA, { enabled: true });
      const snapA = createSqliteBackup(coreA);
      coreA.setBackupOffsiteConfig({
        dir: sharedDir,
        autoCopy: true,
        computerName: "Alex's old laptop",
      });
      await syncBackupsToOffsiteDir(coreA);

      // Computer B also creates a backup in the same second, pointing to the same shared folder
      const snapB = createSqliteBackup(coreB);
      expect(snapB.filename).toBe(snapA.filename);
      coreB.setBackupOffsiteConfig({
        dir: sharedDir,
        autoCopy: true,
        computerName: "Alex's new laptop",
      });
      await syncBackupsToOffsiteDir(coreB);

      const pathA = findBackup(coreB, snapA.filename, {
        source: "offsite",
        computerName: "Alex's old laptop",
      });
      expect(pathA).toBe(join(sharedDir, "Alex's old laptop", snapA.filename));

      const restored = await coreB.restoreBackup(pathA ?? "", {
        backupComputerName: "Alex's old laptop",
      });
      expect(restored.copiedFiles).toBe(1);
      expect(restored.notBroughtAlong).toEqual(["email", "t3"]);
      expect(coreB.listItems().map((i) => i.title)).toEqual(["Ship release"]);
      expect(readFileSync(findFile(coreB.filesDir, photo) ?? "", "utf8")).toBe("sketch-bytes");
      expect(coreB.getBackupOffsiteConfig().computerName).toBe("Alex's new laptop");
    } finally {
      coreA.close();
      coreB.close();
    }
  });

  it("strips old computer local settings and reports notBroughtAlong when restoring onto a fresh machine or completely damaged DB", async () => {
    const oldMirror = join(dir, "old-mirror");
    const oldDrive = join(dir, "old-drive");
    mkdirSync(oldMirror, { recursive: true });
    mkdirSync(oldDrive, { recursive: true });

    updateEmailSettings(core, {
      enabled: true,
      address: "tasks@example.com",
      approvedSenders: ["alex@example.com"],
    });
    updateT3Settings(core, { enabled: true });
    core.setVaultMirrorDir(oldMirror);
    core.setBackupOffsiteConfig({
      dir: oldDrive,
      autoCopy: true,
      computerName: "Alex's old laptop",
    });
    core.setRequireBrowserToken(true);
    core.createItem({ title: "Migrated item" });
    const backup = backUp();

    // 1. Fresh machine (targetDbPath does NOT exist yet — e.g. CLI `b4work backup restore --db ...`)
    const freshDbPath = join(dir, "fresh-machine", "state.sqlite");
    const freshResult = await restoreSqliteBackup({
      backupPath: backup,
      targetDbPath: freshDbPath,
    });
    expect(freshResult.preRestoreBackupPath).toBeNull();
    expect(freshResult.notBroughtAlong).toEqual(["email", "t3", "mirror", "backup_copies"]);

    const freshCore = new B4WorkCore(freshDbPath);
    try {
      expect(titles(freshCore)).toEqual(["Migrated item"]);
      expect(getEmailSettings(freshCore).enabled).toBe(false);
      expect(getT3Settings(freshCore).enabled).toBe(false);
      expect(freshCore.getVaultMirrorDir()).toBeNull();
      expect(freshCore.getBackupOffsiteConfig().dir).toBeNull();
      expect(freshCore.getRequireBrowserToken()).toBe(false);
      expect(freshCore.getLastRestore()?.notBroughtAlong).toEqual([
        "email",
        "t3",
        "mirror",
        "backup_copies",
      ]);
    } finally {
      freshCore.close();
    }

    // 2. Completely damaged non-SQLite target DB file
    const corruptDbPath = join(dir, "corrupt-machine", "state.sqlite");
    mkdirSync(join(dir, "corrupt-machine"), { recursive: true });
    writeFileSync(corruptDbPath, "not-a-sqlite-database", "utf8");
    const corruptResult = await restoreSqliteBackup({
      backupPath: backup,
      targetDbPath: corruptDbPath,
    });
    expect(corruptResult.preRestoreBackupPath).toMatch(/b4work-pre-restore-corrupt-/);
    expect(corruptResult.notBroughtAlong).toEqual(["email", "t3", "mirror", "backup_copies"]);

    const corruptRecovered = new B4WorkCore(corruptDbPath);
    try {
      expect(getEmailSettings(corruptRecovered).enabled).toBe(false);
      expect(getT3Settings(corruptRecovered).enabled).toBe(false);
      expect(corruptRecovered.getVaultMirrorDir()).toBeNull();
      expect(corruptRecovered.getBackupOffsiteConfig().dir).toBeNull();
      expect(corruptRecovered.getRequireBrowserToken()).toBe(false);
    } finally {
      corruptRecovered.close();
    }
  });

  it("preserves this computer's readable settings when VACUUM INTO fails on a partially damaged DB", async () => {
    const oldMirror = join(dir, "old-mirror-2");
    const oldDrive = join(dir, "old-drive-2");
    const localDriveRaw = join(dir, "local-drive-2");
    mkdirSync(oldMirror, { recursive: true });
    mkdirSync(oldDrive, { recursive: true });
    mkdirSync(localDriveRaw, { recursive: true });
    const localDrive = realpathSync(localDriveRaw);

    updateEmailSettings(core, {
      enabled: true,
      address: "old@example.com",
      approvedSenders: ["alex@example.com"],
    });
    updateT3Settings(core, { enabled: true });
    core.setVaultMirrorDir(oldMirror);
    core.setBackupOffsiteConfig({ dir: oldDrive, autoCopy: true, computerName: "Old Mac" });
    core.createItem({ title: "Good backup item" });
    const backup = backUp();

    // Create a second machine's DB with its OWN backup copies folder, then corrupt a page in `items`
    // so VACUUM INTO fails while `app_state` stays readable.
    const damagedDir = join(dir, "partially-damaged");
    const damagedDbPath = join(damagedDir, "state.sqlite");
    const damagedCore = new B4WorkCore(damagedDbPath);
    try {
      damagedCore.setBackupOffsiteConfig({
        dir: localDrive,
        autoCopy: true,
        computerName: "Current Mac",
      });
      for (let i = 0; i < 60; i += 1) {
        damagedCore.createItem({ title: `Damaged item ${i} ${"payload ".repeat(25)}` });
      }
      damagedCore.conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      const row = damagedCore.conn.db
        .prepare("SELECT pageno FROM dbstat WHERE name = 'items' ORDER BY pageno DESC LIMIT 1")
        .get() as { pageno: number } | undefined;
      const pageSize = (
        damagedCore.conn.db.prepare("PRAGMA page_size;").get() as { page_size: number }
      ).page_size;
      const targetPage = row?.pageno ?? 2;
      const fd = openSync(damagedDbPath, "r+");
      try {
        writeSync(fd, Buffer.alloc(pageSize, 0xaa), 0, pageSize, (targetPage - 1) * pageSize);
      } finally {
        closeSync(fd);
      }
    } finally {
      damagedCore.close();
    }

    const result = await restoreSqliteBackup({
      backupPath: backup,
      targetDbPath: damagedDbPath,
    });
    expect(result.preRestoreBackupPath).toMatch(/b4work-pre-restore-corrupt-/);
    // Preserved local backup_copies setting and reported the other three unconfigured features!
    expect(result.notBroughtAlong).toEqual(["email", "t3", "mirror"]);

    const recovered = new B4WorkCore(damagedDbPath);
    try {
      expect(recovered.getBackupOffsiteConfig().dir).toBe(localDrive);
      expect(recovered.getBackupOffsiteConfig().computerName).toBe("Current Mac");
      expect(getEmailSettings(recovered).enabled).toBe(false);
      expect(getT3Settings(recovered).enabled).toBe(false);
      expect(recovered.getVaultMirrorDir()).toBeNull();
    } finally {
      recovered.close();
    }
  });

  it("never copies external -wal/-shm sidecars during backup restore and skips symlinked -wal when saving a damaged DB", async () => {
    core.createItem({ title: "Safe restored item" });
    const backup = backUp();

    // Plant a bogus/symlinked -wal next to the backup file: restore must ignore it completely!
    const rogueWal = `${backup}-wal`;
    if (process.platform !== "win32") {
      const outside = join(dir, "outside.txt");
      writeFileSync(outside, "secret-outside-file", "utf8");
      symlinkSync(outside, rogueWal);
    } else {
      writeFileSync(rogueWal, "corrupt-wal-bytes", "utf8");
    }

    const targetDir = join(dir, "safe-restore-target");
    const targetDb = join(targetDir, "state.sqlite");
    const res = await restoreSqliteBackup({ backupPath: backup, targetDbPath: targetDb });
    expect(res.counts.items).toBe(1);
    rmSync(rogueWal, { force: true });

    // Damaged live DB with a symlinked -wal: setAsideCurrentData must NOT copy the symlink target!
    if (process.platform !== "win32") {
      const damagedDir = join(dir, "damaged-symlink-wal");
      mkdirSync(damagedDir, { recursive: true });
      const damagedDb = join(damagedDir, "state.sqlite");
      const outsideSecret = join(dir, "secret-target.txt");
      writeFileSync(outsideSecret, "do-not-copy", "utf8");
      writeFileSync(damagedDb, "not-a-sqlite-db", "utf8");
      symlinkSync(outsideSecret, `${damagedDb}-wal`);

      const recovered = await restoreSqliteBackup({
        backupPath: backup,
        targetDbPath: damagedDb,
      });
      expect(recovered.preRestoreBackupPath).toMatch(/b4work-pre-restore-corrupt-/);
      expect(existsSync(`${recovered.preRestoreBackupPath ?? ""}-wal`)).toBe(false);
    }
  });

  it("rethrows transient non-corruption errors in setAsideCurrentData instead of misclassifying as corruption or wiping local settings", async () => {
    const localDriveRaw = join(dir, "keep-local-drive");
    mkdirSync(localDriveRaw, { recursive: true });
    const localDrive = realpathSync(localDriveRaw);

    core.setBackupOffsiteConfig({
      dir: localDrive,
      autoCopy: true,
      computerName: "My Laptop",
    });
    core.createItem({ title: "Original work" });
    const backup = backUp();
    core.createItem({ title: "Newer local work" });

    // 1. Cross-platform: SQLITE_BUSY (exclusive lock held by an active connection) must throw
    //    CONFLICT and MUST NOT create a b4work-pre-restore-corrupt-* raw copy.
    core.conn.db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
    core.conn.db
      .prepare("UPDATE app_state SET updated_at = updated_at WHERE key = 'backup_offsite_config'")
      .run();
    try {
      expect(() => setAsideCurrentData(dbPath, undefined, { busyTimeoutMs: 50 })).toThrow(
        /nothing was changed/i,
      );
      expect(
        readdirSync(backupsDir).filter((name) => name.includes("pre-restore-corrupt")),
      ).toEqual([]);
      expect(readdirSync(backupsDir).filter((name) => name.endsWith(".partial"))).toEqual([]);
    } finally {
      core.conn.db.exec("ROLLBACK; PRAGMA locking_mode = NORMAL;");
      // In SQLite WAL mode, leaving EXCLUSIVE locking_mode takes effect on the next write transaction.
      core.conn.db.exec("BEGIN IMMEDIATE; COMMIT;");
    }

    // 2. Non-root POSIX: read-only backups dir causes VACUUM INTO to fail with a storage error ->
    //    restore aborts without touching the DB, creating a corrupt copy, or wiping local settings.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      chmodSync(backupsDir, 0o555);
      try {
        await expect(core.restoreBackup(backup)).rejects.toThrow(/may not write|read-only/i);
      } finally {
        chmodSync(backupsDir, 0o755);
      }
      expect(
        readdirSync(backupsDir).filter((name) => name.includes("pre-restore-corrupt")),
      ).toEqual([]);
      expect(titles()).toEqual(["Newer local work", "Original work"]);
      expect(core.getBackupOffsiteConfig().dir).toBe(localDrive);
    }
  });

  it("replaceDatabaseFile unlinks -wal, -shm, and -journal ONLY after renameSync succeeds", () => {
    core.createItem({ title: "Source backup row" });
    const targetDir = join(dir, "replace-atomic");
    mkdirSync(targetDir, { recursive: true });
    const targetPath = join(targetDir, "state.sqlite");
    writeFileSync(targetPath, "original-main-bytes");
    writeFileSync(`${targetPath}-wal`, "uncheckpointed-wal-bytes");
    writeFileSync(`${targetPath}-shm`, "shm-bytes");
    writeFileSync(`${targetPath}-journal`, "journal-bytes");

    // 1. If renameSync fails, original file and ALL sidecars must survive untouched, and temp file is removed.
    expect(() =>
      replaceDatabaseFile(core.conn.db, targetPath, {
        renameFile: () => {
          const err = new Error("EPERM: simulated rename failure") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
    ).toThrow(/simulated rename failure/);

    expect(readFileSync(targetPath, "utf8")).toBe("original-main-bytes");
    expect(readFileSync(`${targetPath}-wal`, "utf8")).toBe("uncheckpointed-wal-bytes");
    expect(readFileSync(`${targetPath}-shm`, "utf8")).toBe("shm-bytes");
    expect(readFileSync(`${targetPath}-journal`, "utf8")).toBe("journal-bytes");
    expect(readdirSync(targetDir).filter((n) => n.startsWith(".b4work-restore-"))).toEqual([]);

    // 2. When renameSync succeeds, new database is swapped in and all three sidecars are removed.
    replaceDatabaseFile(core.conn.db, targetPath);
    expect(existsSync(`${targetPath}-wal`)).toBe(false);
    expect(existsSync(`${targetPath}-shm`)).toBe(false);
    expect(existsSync(`${targetPath}-journal`)).toBe(false);
    const check = new B4WorkCore(targetPath);
    try {
      expect(titles(check)).toEqual(["Source backup row"]);
    } finally {
      check.close();
    }
  });

  it("overwriteDatabase retries transient SQLITE_BUSY during backup() and succeeds once writer clears", async () => {
    core.createItem({ title: "Before overwrite" });
    const srcPath = join(dir, "src.sqlite");
    const srcCore = new B4WorkCore(srcPath);
    try {
      srcCore.createItem({ title: "Restored after busy retry" });

      let attempts = 0;
      await overwriteDatabase(srcCore.conn.db, dbPath, {
        isOpen: true,
        retryDelaysMs: [5, 5, 5],
        backupFn: async (src, dst, opts) => {
          attempts += 1;
          if (attempts < 3) {
            const busyErr = new Error("database is locked") as Error & {
              errcode?: number;
              errstr?: string;
            };
            busyErr.errcode = 5;
            busyErr.errstr = "database is locked";
            throw busyErr;
          }
          const { backup } = await import("node:sqlite");
          return backup(src, dst, opts);
        },
      });
      expect(attempts).toBe(3);
      expect(titles()).toEqual(["Restored after busy retry"]);

      // Exhausted retries fail cleanly with CONFLICT
      await expect(
        overwriteDatabase(srcCore.conn.db, dbPath, {
          isOpen: true,
          retryDelaysMs: [5, 5],
          backupFn: async () => {
            const busyErr = new Error("database is locked") as Error & { errcode?: number };
            busyErr.errcode = 5;
            throw busyErr;
          },
        }),
      ).rejects.toThrow(/nothing was changed\. Try again/);
    } finally {
      srcCore.close();
    }
  });

  it("clears email_messages.needs_agent on restore and handles older databases without email_messages", async () => {
    updateEmailSettings(core, {
      enabled: true,
      address: "tasks@example.com",
      approvedSenders: ["alex@example.com"],
      since: "2026-12-01T00:00:00.000Z",
    });
    const added = addEmail(
      core,
      {
        messageKey: "msg-restore-1",
        threadKey: "thread-restore-1",
        messageId: "<restore-1@example.com>",
        from: "Alex <alex@example.com>",
        fromAddress: "alex@example.com",
        approvedSender: true,
        subject: "Review backup restore",
        receivedAt: "2026-12-20T10:00:00.000Z",
        text: "Please check this",
        replyText: "Please check this",
        attachments: [],
        url: null,
      },
      { spaceId: null, agentSince: "2026-12-01T00:00:00.000Z" },
    );
    expect(added.action).toBe("created");
    expect(
      (
        core.conn.db
          .prepare("SELECT COUNT(*) AS cnt FROM email_messages WHERE needs_agent = 1")
          .get() as { cnt: number }
      ).cnt,
    ).toBe(1);

    const backup = backUp();
    core.createItem({ title: "Added after email backup" });

    await core.restoreBackup(backup);

    expect(
      (
        core.conn.db
          .prepare("SELECT COUNT(*) AS cnt FROM email_messages WHERE needs_agent = 1")
          .get() as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      takeEmailAgentStarts(core, {
        since: "2026-12-01T00:00:00.000Z",
        maxPerHour: 10,
      }),
    ).toEqual([]);

    // Older backup without email_messages table restores cleanly
    const olderBackupPath = join(dir, "older-no-email-messages.sqlite");
    const olderCore = new B4WorkCore(olderBackupPath);
    try {
      olderCore.createItem({ title: "Older schema task" });
    } finally {
      olderCore.close();
    }
    const olderRaw = new DatabaseSync(olderBackupPath);
    try {
      olderRaw.exec("DROP TABLE email_messages;");
      olderRaw.exec("DROP TABLE email_agent_starts;");
      olderRaw.exec("DELETE FROM schema_migrations WHERE namespace = 'email';");
    } finally {
      olderRaw.close();
    }

    await core.restoreBackup(olderBackupPath);
    expect(titles()).toEqual(["Older schema task"]);

    // Guard itself is a safe no-op even if email_messages does not exist on the handle
    const noEmailDb = new B4WorkCore(":memory:");
    try {
      noEmailDb.conn.db.exec("DROP TABLE email_messages;");
      expect(() => clearPendingEmailAgentStarts(noEmailDb)).not.toThrow();
    } finally {
      noEmailDb.close();
    }
  });
});
