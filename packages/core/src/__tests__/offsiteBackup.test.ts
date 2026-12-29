import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  browseBackupsInFolder,
  browseBackupsInFolderAsync,
  createSqliteBackup,
  defaultComputerName,
  findBackup,
  getBackupOffsiteStatus,
  getBackupOffsiteStatusAsync,
  listBackups,
  startOffsiteBackupSync,
  syncBackupsToOffsiteDir,
  validateComputerName,
} from "../backup.ts";
import { createBackupKeyRecord, toWorkerEncryptionMaterial } from "../backupCrypto.ts";
import { B4WorkError } from "../errors.ts";
import { addFile } from "../files.ts";
import { resolveSafeBackupCopyDir } from "../mirrorPaths.ts";
import {
  isOffsiteFolderHanging,
  runOffsiteApplyEncryptionInWorker,
  runOffsiteBrowseInWorker,
  runOffsiteStageBackupInWorker,
  setOffsiteWorkerTestHooks,
} from "../offsiteWorkerClient.ts";

async function waitForFolderToClear(dir: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isOffsiteFolderHanging(dir) && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  expect(isOffsiteFolderHanging(dir)).toBe(false);
}

async function renameDirWithRetry(from: string, to: string): Promise<void> {
  // Windows antivirus/indexers can briefly lock a directory right after files are copied into it.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt === 9 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

describe("Off-site backup folder safety and failure visibility", () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-offsite-safe-")));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    setOffsiteWorkerTestHooks(null);
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never recreates a missing or emptied folder after copies were written there, and heals on reconnect", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const diskDir = join(root, "Backup disk");
    const unpluggedDir = join(root, "Backup disk (unplugged)");
    const copiesDir = join(diskDir, "B4Work copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(diskDir, { recursive: true });

    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      const snap1 = createSqliteBackup(core);
      const saved = core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true });
      const computerDir = join(copiesDir, saved.computerName ?? "");

      // First copy creates only the final folder segment and reports createdFolder = true
      const first = await syncBackupsToOffsiteDir(core);
      expect(first.createdFolder).toBe(true);
      expect(first.copied).toEqual([snap1.filename]);
      expect(existsSync(join(computerDir, snap1.filename))).toBe(true);

      // Second copy finds the folder already present
      const second = await syncBackupsToOffsiteDir(core);
      expect(second.createdFolder).toBe(false);
      expect(second.skipped).toEqual([snap1.filename]);

      // Unplug the external disk (parent folder disappears!)
      await renameDirWithRetry(diskDir, unpluggedDir);
      expect(existsSync(diskDir)).toBe(false);

      // Sync MUST NOT silently recreate the folder on the local disk
      await expect(syncBackupsToOffsiteDir(core)).rejects.toThrow(
        /folder for backup copies is gone/i,
      );
      expect(existsSync(diskDir)).toBe(false);
      expect(existsSync(copiesDir)).toBe(false);
      expect(core.getBackupOffsiteConfig().dir).toBe(copiesDir);
      expect(getBackupOffsiteStatus(core).destinationAccessible).toBe(false);

      // Simulate an empty mountpoint stub (even with a stray .DS_Store)
      mkdirSync(copiesDir, { recursive: true });
      writeFileSync(join(copiesDir, ".DS_Store"), "", "utf8");
      await expect(syncBackupsToOffsiteDir(core)).rejects.toThrow(/empty/i);
      expect(existsSync(join(computerDir, snap1.filename))).toBe(false);
      expect(getBackupOffsiteStatus(core).destinationAccessible).toBe(false);
      rmSync(diskDir, { recursive: true, force: true });

      // Reconnect the disk -> sync heals automatically and copies a new snapshot
      await renameDirWithRetry(unpluggedDir, diskDir);
      now = new Date("2026-12-20T12:00:00.000Z");
      const snap2 = createSqliteBackup(core);
      const healed = await syncBackupsToOffsiteDir(core);
      expect(healed.copied).toEqual([snap2.filename]);
      expect(healed.failed).toEqual([]);
      expect(core.getBackupOffsiteConfig().lastError).toBeNull();
      expect(core.getBackupOffsiteConfig().firstErrorAt).toBeNull();
      expect(getBackupOffsiteStatus(core).destinationAccessible).toBe(true);
    } finally {
      core.close();
    }
  });

  it("rejects relative paths, mistyped missing parents, files, symlinks, and B4Work's data dir with plain messages", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const dbPath = join(dbDir, "state.sqlite");
    mkdirSync(dbDir, { recursive: true });

    const regularFile = join(root, "not-a-folder.txt");
    writeFileSync(regularFile, "hello", "utf8");

    const realFolder = join(root, "real-drive");
    mkdirSync(realFolder, { recursive: true });
    const symlinkFolder = join(root, "link-drive");
    symlinkSync(realFolder, symlinkFolder);

    const core = new B4WorkCore(dbPath);
    try {
      // Relative path rejected
      expect(() => resolveSafeBackupCopyDir("backups-copy", dbPath)).toThrow(
        "Use a full path to the folder, starting with / or ~.",
      );

      // Plain-language messages for file, symlink root, and data folder
      expect(() => resolveSafeBackupCopyDir(regularFile, dbPath)).toThrow(
        "That is a file, not a folder.",
      );
      expect(() => resolveSafeBackupCopyDir(symlinkFolder, dbPath)).toThrow(
        "That folder is a link to another folder. Choose the real folder instead.",
      );
      expect(() => resolveSafeBackupCopyDir(join(dbDir, "backups"), dbPath)).toThrow(
        "Choose a folder outside B4Work's own data folder.",
      );

      // A folder INSIDE a symlinked parent is allowed
      const insideSymlink = join(symlinkFolder, "B4Work copies");
      const resolvedInside = resolveSafeBackupCopyDir(insideSymlink, dbPath);
      expect(resolvedInside).toBe(join(realFolder, "B4Work copies"));

      // Mistyped parent path is rejected WITHOUT creating any folder
      const mistyped = join(root, "Backup dsik", "B4Work copies");
      expect(() => core.setBackupOffsiteConfig({ dir: mistyped })).toThrow(B4WorkError);
      await expect(
        syncBackupsToOffsiteDir(core, { targetDir: mistyped, createIfMissing: true }),
      ).rejects.toThrow(/folder above this one doesn't exist/i);
      expect(existsSync(join(root, "Backup dsik"))).toBe(false);
    } finally {
      core.close();
    }
  });

  it("surfaces backupCopyProblem in getBootstrap only after failing for more than a day", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const copiesDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });

    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      createSqliteBackup(core);
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true });
      await syncBackupsToOffsiteDir(core);

      // Healthy -> quiet
      expect(core.getBootstrap().backupCopyProblem).toBeNull();

      // Folder disappears and a copy fails -> still quiet after 2 hours
      rmSync(copiesDir, { recursive: true, force: true });
      now = new Date("2026-12-20T10:00:00.000Z");
      core.recordBackupOffsiteSync({ error: "The folder for backup copies is gone." });
      now = new Date("2026-12-20T12:00:00.000Z");
      expect(core.getBootstrap().backupCopyProblem).toBeNull();

      // Failing for 25 hours -> surfaced on Today via bootstrap
      now = new Date("2026-12-21T11:00:00.000Z");
      const problem = core.getBootstrap().backupCopyProblem;
      expect(problem).not.toBeNull();
      expect(problem?.since).toBe("2026-12-20T10:00:00.000Z");
      expect(problem?.message).toMatch(/gone/i);

      // Once re-initialized and synced cleanly, the problem clears immediately
      mkdirSync(copiesDir, { recursive: true });
      await syncBackupsToOffsiteDir(core, { createIfMissing: true });
      expect(core.getBootstrap().backupCopyProblem).toBeNull();
    } finally {
      core.close();
    }
  });

  it("checks non-empty off-site folders asynchronously via known backups and reports async status", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const copiesDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });

    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      const snap1 = createSqliteBackup(core);
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true });
      await syncBackupsToOffsiteDir(core);

      // Second snapshot copies cleanly via async fs/promises while verifying existing copy via lstat
      now = new Date("2026-12-20T12:00:00.000Z");
      const snap2 = createSqliteBackup(core);
      const res = await syncBackupsToOffsiteDir(core);
      expect(res.skipped).toEqual([snap1.filename]);
      expect(res.copied).toEqual([snap2.filename]);

      const asyncStatus = await getBackupOffsiteStatusAsync(core);
      expect(asyncStatus.destinationAccessible).toBe(true);
      expect(asyncStatus.syncedCount).toBe(2);
      expect(asyncStatus.syncedFilenames).toContain(snap1.filename);
      expect(asyncStatus.syncedFilenames).toContain(snap2.filename);
    } finally {
      core.close();
    }
  });

  it("sanitizes default hostnames and rejects unsafe or reserved computer folder names", () => {
    expect(defaultComputerName("Alex-Laptop.local")).toBe("Alex-Laptop");
    expect(defaultComputerName("  Alex/Work:Mac.local  ")).toBe("Alex-Work-Mac");
    expect(defaultComputerName("localhost")).toBe("This computer");
    expect(defaultComputerName("files")).toBe("This computer");
    expect(defaultComputerName("CON")).toBe("This computer");
    expect(defaultComputerName("")).toBe("This computer");

    expect(validateComputerName("  Alex's   laptop  ")).toBe("Alex's laptop");
    for (const bad of [
      "",
      "   ",
      "../escape",
      "a/b",
      "a\\b",
      ".hidden",
      "trailing.",
      "a..b",
      "files",
      "Files",
      "CON",
      "nul.txt",
      "bad\u0007name",
      "x".repeat(65),
    ]) {
      expect(() => validateComputerName(bad), `expected reject: ${JSON.stringify(bad)}`).toThrow(
        B4WorkError,
      );
    }
  });

  it("two computers sharing one folder write to separate subfolders, keep same-second backups distinct, and restore the chosen computer's data", async () => {
    const root = makeTempDir();
    const sharedDir = join(root, "Shared Backups");
    mkdirSync(sharedDir, { recursive: true });

    // Both computers run in the exact same second so both create the same backup filename
    const sameSecond = new Date("2026-12-25T21:29:35.000Z");
    const coreA = new B4WorkCore(join(root, "computer-a", "state.sqlite"), {
      clock: () => sameSecond,
    });
    const coreB = new B4WorkCore(join(root, "computer-b", "state.sqlite"), {
      clock: () => sameSecond,
    });

    try {
      coreA.createItem({ title: "Old laptop task" });
      coreA.createPage({ title: "Old laptop notes", contentMd: "Real content from A" });
      const snapA = createSqliteBackup(coreA);
      coreA.setBackupOffsiteConfig({
        dir: sharedDir,
        autoCopy: true,
        computerName: "Alex's old laptop",
      });
      await syncBackupsToOffsiteDir(coreA);

      // Computer B is an empty fresh workspace that makes a backup in the exact same second
      const snapB = createSqliteBackup(coreB);
      expect(snapB.filename).toBe(snapA.filename);
      coreB.setBackupOffsiteConfig({
        dir: sharedDir,
        autoCopy: true,
        computerName: "Alex's new laptop",
      });
      await syncBackupsToOffsiteDir(coreB);

      // Both files exist in separate computer subfolders without overwriting each other
      const pathA = join(sharedDir, "Alex's old laptop", snapA.filename);
      const pathB = join(sharedDir, "Alex's new laptop", snapB.filename);
      expect(existsSync(pathA)).toBe(true);
      expect(existsSync(pathB)).toBe(true);
      expect(readFileSync(pathA).equals(readFileSync(pathB))).toBe(false);

      // Computer B lists Computer A's backup labeled with Computer A's name and distinct locationKey
      const statusB = await getBackupOffsiteStatusAsync(coreB);
      expect(statusB.onlyOffsite).toHaveLength(1);
      expect(statusB.onlyOffsite[0]).toMatchObject({
        filename: snapA.filename,
        computerName: "Alex's old laptop",
        source: "offsite",
        locationKey: `offsite:Alex's old laptop/${snapA.filename}`,
      });

      // Computer A lists Computer B's backup labeled with Computer B's name
      const statusA = getBackupOffsiteStatus(coreA);
      expect(statusA.onlyOffsite).toHaveLength(1);
      expect(statusA.onlyOffsite[0]).toMatchObject({
        filename: snapB.filename,
        computerName: "Alex's new laptop",
        source: "offsite",
      });

      // findBackup with source+computerName picks Computer A's file, NOT Computer B's local empty file
      const foundA = findBackup(coreB, snapA.filename, {
        source: "offsite",
        computerName: "Alex's old laptop",
      });
      expect(foundA).toBe(pathA);

      // Restoring Computer A's backup on Computer B brings over Computer A's real data
      await coreB.restoreBackup(foundA ?? "", { backupComputerName: "Alex's old laptop" });
      expect(coreB.listItems().map((i) => i.title)).toEqual(["Old laptop task"]);
      expect(coreB.listPages().map((p) => p.title)).toEqual(["Old laptop notes"]);
      expect(coreB.getLastRestore()?.backupComputerName).toBe("Alex's old laptop");
    } finally {
      coreA.close();
      coreB.close();
    }
  });

  it("never overwrites an existing complete SQLite backup with different contents (even same size), while replacing truncated or corrupt partial files atomically", async () => {
    const root = makeTempDir();
    const sharedDir = join(root, "Shared Backups");
    mkdirSync(sharedDir, { recursive: true });

    let nowA = new Date("2026-12-25T21:29:35.000Z");
    const sameSecond = new Date("2026-12-25T21:29:35.000Z");
    const coreA = new B4WorkCore(join(root, "computer-a", "state.sqlite"), {
      clock: () => nowA,
    });
    const coreB = new B4WorkCore(join(root, "computer-b", "state.sqlite"), {
      clock: () => sameSecond,
    });

    try {
      // Two fresh B4Works with the SAME computer name and SAME timestamp -> same byte size, different contents!
      coreA.createItem({ title: "Alpha" });
      coreB.createItem({ title: "Bravo" });
      const snapA = createSqliteBackup(coreA);
      const snapB = createSqliteBackup(coreB);
      expect(snapA.filename).toBe(snapB.filename);

      const sameName = "Workstation";
      coreA.setBackupOffsiteConfig({ dir: sharedDir, autoCopy: true, computerName: sameName });
      await syncBackupsToOffsiteDir(coreA);

      const compDir = join(sharedDir, sameName);
      const originalBytes = readFileSync(join(compDir, snapA.filename));

      // Computer B syncs into the same subfolder: MUST NOT overwrite Computer A's valid backup!
      coreB.setBackupOffsiteConfig({ dir: sharedDir, autoCopy: true, computerName: sameName });
      const firstB = await syncBackupsToOffsiteDir(coreB);
      const suffixedName = snapB.filename.replace(/\.sqlite$/, "-1.sqlite");
      expect(firstB.copied).toEqual([suffixedName]);
      expect(firstB.failed).toEqual([]);
      // Original file untouched byte-for-byte
      expect(readFileSync(join(compDir, snapA.filename)).equals(originalBytes)).toBe(true);
      // Computer B's copy written safely under non-colliding suffix, with no leftover .partial files
      expect(existsSync(join(compDir, suffixedName))).toBe(true);
      expect(readdirSync(compDir).some((f) => f.endsWith(".partial"))).toBe(false);

      // Re-running sync on Computer B matches SHA-256 of the suffixed copy and skips (no -2.sqlite!)
      const secondB = await syncBackupsToOffsiteDir(coreB);
      expect(secondB.copied).toEqual([]);
      expect(secondB.skipped).toEqual([snapB.filename]);
      expect(readdirSync(compDir).sort()).toEqual([suffixedName, snapA.filename].sort());

      // Now simulate a truncated / broken partial copy in the destination -> MUST be replaced atomically
      nowA = new Date("2026-12-26T09:00:00.000Z");
      const snapC = createSqliteBackup(coreA);
      const brokenPath = join(compDir, snapC.filename);
      writeFileSync(
        brokenPath,
        Buffer.concat([Buffer.from("SQLite format 3\0", "ascii"), Buffer.alloc(120, 0)]),
      );

      const healSync = await syncBackupsToOffsiteDir(coreA);
      expect(healSync.copied).toEqual([snapC.filename]);
      expect(healSync.failed).toEqual([]);
      const localBytes = readFileSync(join(root, "computer-a", "backups", snapC.filename));
      expect(readFileSync(brokenPath).equals(localBytes)).toBe(true);
      expect(readdirSync(compDir).some((f) => f.endsWith(".partial"))).toBe(false);
    } finally {
      coreA.close();
      coreB.close();
    }
  });

  it("scans legacy top-level backups and 1-level subfolders while ignoring hidden dirs, symlinked dirs, and files/, and browseBackupsInFolder is strictly read-only", async () => {
    const root = makeTempDir();
    const browseDir = join(root, "USB Backups");
    mkdirSync(browseDir, { recursive: true });

    const sameSecond = new Date("2026-12-25T10:00:00.000Z");
    const coreA = new B4WorkCore(join(root, "a", "state.sqlite"), { clock: () => sameSecond });
    const coreB = new B4WorkCore(join(root, "b", "state.sqlite"), { clock: () => sameSecond });
    try {
      coreA.createItem({ title: "Legacy top-level item" });
      coreB.createItem({ title: "Subfolder item" });
      const snapA = createSqliteBackup(coreA);
      const snapB = createSqliteBackup(coreB);
      expect(snapA.filename).toBe(snapB.filename);

      // Place legacy top-level backup + per-computer subfolder backup with the SAME filename
      copyFileSync(join(root, "a", "backups", snapA.filename), join(browseDir, snapA.filename));
      mkdirSync(join(browseDir, "Alex's laptop"), { recursive: true });
      copyFileSync(
        join(root, "b", "backups", snapB.filename),
        join(browseDir, "Alex's laptop", snapB.filename),
      );

      // Noise that MUST be ignored safely: hidden dir, symlinked dir, files/ dir, and 2-level nested dir
      mkdirSync(join(browseDir, ".hidden"), { recursive: true });
      copyFileSync(
        join(root, "a", "backups", snapA.filename),
        join(browseDir, ".hidden", snapA.filename),
      );
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      copyFileSync(join(root, "a", "backups", snapA.filename), join(outside, snapA.filename));
      symlinkSync(outside, join(browseDir, "SymlinkComputer"));
      mkdirSync(join(browseDir, "files"), { recursive: true });
      copyFileSync(
        join(root, "a", "backups", snapA.filename),
        join(browseDir, "files", snapA.filename),
      );
      mkdirSync(join(browseDir, "Alex's laptop", "nested"), { recursive: true });
      copyFileSync(
        join(root, "a", "backups", snapA.filename),
        join(browseDir, "Alex's laptop", "nested", snapA.filename),
      );

      // Make browseDir read-only (0o555) to prove read-only browsing works on USB sticks and writes nothing!
      chmodSync(browseDir, 0o555);
      try {
        const beforeEntries = readdirSync(browseDir).sort();
        const foundSync = browseBackupsInFolder(browseDir);
        const foundAsync = await browseBackupsInFolderAsync(browseDir);

        expect(foundSync.dir).toBe(browseDir);
        expect(foundAsync.dir).toBe(browseDir);
        expect(foundSync.backups).toHaveLength(2);
        expect(foundAsync.backups).toHaveLength(2);

        const topLevel = foundAsync.backups.find((b) => b.computerName === null);
        const subfolder = foundAsync.backups.find((b) => b.computerName === "Alex's laptop");
        expect(topLevel).toMatchObject({
          filename: snapA.filename,
          computerName: null,
          source: "folder",
          locationKey: `folder:${snapA.filename}`,
        });
        expect(subfolder).toMatchObject({
          filename: snapB.filename,
          computerName: "Alex's laptop",
          source: "folder",
          locationKey: `folder:Alex's laptop/${snapB.filename}`,
        });

        // Distinct lookup via findBackup never confuses top-level (computerName: null) with subfolder
        expect(
          findBackup(coreB, snapA.filename, {
            source: "folder",
            dir: browseDir,
            computerName: null,
          }),
        ).toBe(join(browseDir, snapA.filename));
        expect(
          findBackup(coreB, snapB.filename, {
            source: "folder",
            dir: browseDir,
            computerName: "Alex's laptop",
          }),
        ).toBe(join(browseDir, "Alex's laptop", snapB.filename));

        // Nothing was written to browseDir
        expect(readdirSync(browseDir).sort()).toEqual(beforeEntries);
        // listBackups directly also sees both top-level and subfolder entries
        expect(listBackups("", browseDir, { includeSubfolders: true })).toHaveLength(2);
      } finally {
        chmodSync(browseDir, 0o755);
      }

      // Symlinked root is rejected for browsing too
      const symlinkRoot = join(root, "link-usb");
      symlinkSync(browseDir, symlinkRoot);
      expect(() => browseBackupsInFolder(symlinkRoot)).toThrow(/link to another folder/i);
    } finally {
      coreA.close();
      coreB.close();
    }
  });

  it("isolates a hanging off-site folder in a killable worker, keeps parent fs I/O responsive, rejects overlapping hangs immediately, and recovers when the folder answers again", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const copiesDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      const snap = createSqliteBackup(core);
      for (let i = 0; i < 4; i += 1) {
        addFile(core, {
          name: `photo-${i}.txt`,
          content: new TextEncoder().encode(`picture-data-${i}`),
        });
      }
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true });
      await syncBackupsToOffsiteDir(core);

      const sampleLocalFile = join(dbDir, "sample.txt");
      writeFileSync(sampleLocalFile, "local-image-bytes", "utf8");

      const spawnedPids: number[] = [];
      const killedPids: number[] = [];
      setOffsiteWorkerTestHooks({
        directives: { hangAccess: true },
        onSpawn: ({ pid }) => {
          if (pid) spawnedPids.push(pid);
        },
        onKill: ({ pid }) => {
          if (pid) killedPids.push(pid);
        },
      });

      const isAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };

      // Repeat hanging checks MORE than Node's 4 libuv threads: local async fs/promises.readFile
      // must keep completing promptly and every timed-out helper child process must be killed!
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const statusPromise = getBackupOffsiteStatusAsync(core, { timeoutMs: 200 });
        const localReads = await Promise.all(
          Array.from({ length: 6 }, () => readFile(sampleLocalFile, "utf8")),
        );
        expect(localReads.every((text) => text === "local-image-bytes")).toBe(true);

        const status = await statusPromise;
        expect(status.destinationAccessible).toBe(false);
        expect(status.filesCountUnknown).toBe(true);
        expect(status.statusError).toMatch(/didn't respond|isn't answering/i);

        // Wait for the killed helper child to finish exiting before starting the next sequential
        // check (otherwise the lingering-worker guard intentionally short-circuits immediately).
        const lastPid = killedPids.at(-1);
        expect(lastPid).toBeDefined();
        const deadline = Date.now() + 2_000;
        while (lastPid && isAlive(lastPid) && Date.now() < deadline) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }
        expect(lastPid ? isAlive(lastPid) : false).toBe(false);
        // Wait for the parent's `exit` handler to prune the exited child from lingeringWorkers.
        await waitForFolderToClear(copiesDir);
      }

      expect(spawnedPids).toHaveLength(5);
      expect(killedPids).toHaveLength(5);

      // When a timed-out call still hasn't exited (e.g. kernel D-state), subsequent calls report
      // immediately without spawning overlapping workers.
      let releaseLingering!: () => void;
      const lingeringHold = new Promise<void>((res) => {
        releaseLingering = res;
      });
      let overlapSpawns = 0;
      setOffsiteWorkerTestHooks({
        directives: { hangAccess: true },
        holdLingeringUntil: () => lingeringHold,
        onSpawn: () => {
          overlapSpawns += 1;
        },
      });

      const firstHung = await getBackupOffsiteStatusAsync(core, { timeoutMs: 200 });
      expect(firstHung.destinationAccessible).toBe(false);
      expect(overlapSpawns).toBe(1);

      const startedImmediate = Date.now();
      const secondImmediate = await getBackupOffsiteStatusAsync(core, { timeoutMs: 5_000 });
      const elapsedImmediate = Date.now() - startedImmediate;
      expect(secondImmediate.destinationAccessible).toBe(false);
      expect(secondImmediate.filesCountUnknown).toBe(true);
      expect(secondImmediate.statusError).toMatch(/isn't answering/i);
      expect(elapsedImmediate).toBeLessThan(500);
      expect(overlapSpawns).toBe(1);

      await expect(syncBackupsToOffsiteDir(core, { timeoutMs: 5_000 })).rejects.toThrow(
        /isn't answering/i,
      );
      expect(overlapSpawns).toBe(1);

      // Release lingering hold and let folder answer again -> immediately recovers!
      releaseLingering();
      await waitForFolderToClear(copiesDir);
      setOffsiteWorkerTestHooks(null);

      const recovered = await getBackupOffsiteStatusAsync(core);
      expect(recovered.destinationAccessible).toBe(true);
      expect(recovered.filesCountUnknown).toBeUndefined();
      expect(recovered.syncedCount).toBe(1);
      expect(recovered.syncedFilenames).toEqual([snap.filename]);
      expect(recovered.totalFiles).toBe(4);
      expect(recovered.syncedFiles).toBe(4);
    } finally {
      core.close();
    }
  });

  it("checks known backup and attachment filenames via lstat even when directory listing hangs", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const copiesDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      const snap = createSqliteBackup(core);
      for (let i = 0; i < 5; i += 1) {
        addFile(core, {
          name: `doc-${i}.txt`,
          content: new TextEncoder().encode(`attachment-content-${i}`),
        });
      }
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true });
      await syncBackupsToOffsiteDir(core);

      // Simulate a macOS FileProvider cloud mount where lstat on known paths works but readdir hangs.
      setOffsiteWorkerTestHooks({ directives: { hangReaddir: true } });

      const status = await getBackupOffsiteStatusAsync(core, { timeoutMs: 250 });
      expect(status.destinationAccessible).toBe(true);
      expect(status.filesCountUnknown).toBeUndefined();
      expect(status.syncedCount).toBe(1);
      expect(status.syncedFilenames).toEqual([snap.filename]);
      expect(status.totalFiles).toBe(5);
      expect(status.syncedFiles).toBe(5);
      expect(status.onlyOffsite).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("resets the copy inactivity timeout on each arriving file, enforces single-flight, and times out cleanly on a real stall", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const slowCopiesDir = join(root, "slow-copies");
    const stallCopiesDir = join(root, "stall-copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(slowCopiesDir, { recursive: true });
    mkdirSync(stallCopiesDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      const snap = createSqliteBackup(core);
      for (let i = 0; i < 6; i += 1) {
        addFile(core, {
          name: `photo-${i}.bin`,
          content: new TextEncoder().encode(`payload-${i}-${"x".repeat(512)}`),
        });
      }

      // 1. Slow multi-file copy: 6 files × 90ms = ~540ms total (> 250ms timeoutMs!),
      //    yet each file arrives within 90ms and resets the inactivity timer -> SUCCEEDS!
      let spawnCount = 0;
      const seenCopiedFiles: number[] = [];
      let firstBackupDir: string | null = null;
      setOffsiteWorkerTestHooks({
        directives: { fileCopyDelayMs: 90 },
        onSpawn: () => {
          spawnCount += 1;
        },
      });

      core.setBackupOffsiteConfig({ dir: slowCopiesDir, autoCopy: true });
      // Also test single-flight: start two concurrent sync calls for the same folder!
      const [firstRes, joinedRes] = await Promise.all([
        syncBackupsToOffsiteDir(core, {
          timeoutMs: 300,
          onFirstBackupLanded: (ev) => {
            firstBackupDir = ev.targetDir;
          },
          onProgress: (p) => {
            if (p.phase === "files") seenCopiedFiles.push(p.copiedFiles);
          },
        }),
        syncBackupsToOffsiteDir(core, { timeoutMs: 300 }),
      ]);

      expect(spawnCount).toBe(1);
      expect(firstBackupDir).toBe(slowCopiesDir);
      expect(firstRes.copied).toEqual([snap.filename]);
      expect(firstRes.copiedFiles).toBe(6);
      expect(firstRes.failed).toEqual([]);
      expect(joinedRes).toEqual(firstRes);
      expect(seenCopiedFiles).toContain(1);
      expect(seenCopiedFiles).toContain(6);

      // 2. True mid-copy stall: stalls on file index 2 (> 250ms inactivity) -> kills worker cleanly,
      //    preserves already-copied backup and first 2 files with no `.part` leftovers.
      let killedPid: number | undefined;
      let landedBeforeStall = false;
      setOffsiteWorkerTestHooks({
        directives: { fileCopyDelayMs: 25, stallOnFileIndex: 2 },
        onKill: ({ pid }) => {
          killedPid = pid;
        },
      });

      await expect(
        syncBackupsToOffsiteDir(core, {
          targetDir: stallCopiesDir,
          createIfMissing: true,
          timeoutMs: 250,
          onFirstBackupLanded: () => {
            landedBeforeStall = true;
          },
        }),
      ).rejects.toThrow(/didn't respond in time/i);

      expect(landedBeforeStall).toBe(true);
      expect(killedPid).toBeDefined();
      const copiedSoFar = readdirSync(join(stallCopiesDir, "files"));
      expect(copiedSoFar).toHaveLength(2);
      expect(copiedSoFar.some((name) => name.endsWith(".part"))).toBe(false);
    } finally {
      core.close();
    }
  });

  it("never joins single-flight sync when encryption/key/computerName differs, and queues one coalesced follow-up sync for snapshots arriving after Stage 1", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const copiesDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });

    let now = new Date("2026-12-20T09:00:00.000Z");
    const core = new B4WorkCore(join(dbDir, "state.sqlite"), { clock: () => now });
    try {
      const snap1 = createSqliteBackup(core);
      for (let i = 0; i < 4; i += 1) {
        addFile(core, {
          name: `slow-${i}.bin`,
          content: new TextEncoder().encode(`slow-payload-${i}`),
        });
      }
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true, computerName: "Laptop A" });

      // 1. New snapshots arriving while a compatible sync is in Stage 2 queue ONE coalesced follow-up sync!
      let syncSpawns = 0;
      setOffsiteWorkerTestHooks({
        directives: { fileCopyDelayMs: 70 },
        onSpawn: ({ op }) => {
          if (op === "sync") syncSpawns += 1;
        },
      });

      const session1 = startOffsiteBackupSync(core);
      await session1.backupsDonePromise; // Stage 1 finished; worker is now in Stage 2 copying slow files

      now = new Date("2026-12-20T09:05:00.000Z");
      const snap2 = createSqliteBackup(core);
      addFile(core, { name: "late-photo.txt", content: new TextEncoder().encode("late-bytes") });
      const session2 = startOffsiteBackupSync(core);
      expect(session2.isJoined).toBe(false);
      expect(session2.id).not.toBe(session1.id);

      // A third arrival while session2 is still queued coalesces into session2 (still 2 workers total!)
      now = new Date("2026-12-20T09:06:00.000Z");
      const snap3 = createSqliteBackup(core);
      const session3 = startOffsiteBackupSync(core);
      expect(session3.isJoined).toBe(true);
      expect(session3.id).toBe(session2.id);

      const [res1, res2, res3] = await Promise.all([
        session1.completionPromise,
        session2.completionPromise,
        session3.completionPromise,
      ]);
      expect(syncSpawns).toBe(2);
      expect(res1.copied).toEqual([snap1.filename]);
      expect(res2.copied.sort()).toEqual([snap2.filename, snap3.filename].sort());
      expect(res3).toEqual(res2);
      expect(existsSync(join(copiesDir, "Laptop A", snap2.filename))).toBe(true);
      expect(existsSync(join(copiesDir, "Laptop A", snap3.filename))).toBe(true);
      expect(readdirSync(join(copiesDir, "files"))).toHaveLength(5);

      // 2. Mismatched computerName or encrypt/keyId MUST NOT join the in-flight sync!
      now = new Date("2026-12-20T09:10:00.000Z");
      const snap4 = createSqliteBackup(core);
      addFile(core, { name: "extra-1.txt", content: new TextEncoder().encode("extra-1") });
      addFile(core, { name: "extra-2.txt", content: new TextEncoder().encode("extra-2") });

      const key1 = await createBackupKeyRecord("first-password-123");
      const key2 = await createBackupKeyRecord("second-password-456");

      let mismatchSpawns = 0;
      setOffsiteWorkerTestHooks({
        directives: { fileCopyDelayMs: 60 },
        onSpawn: ({ op }) => {
          if (op === "sync") mismatchSpawns += 1;
        },
      });

      const plainSession = startOffsiteBackupSync(core, {
        computerName: "Laptop A",
        encrypt: false,
      });
      const renamedSession = startOffsiteBackupSync(core, {
        computerName: "Laptop B",
        encrypt: false,
      });
      const encKey1Session = startOffsiteBackupSync(core, {
        computerName: "Laptop B",
        encrypt: true,
        keyRecord: key1,
      });
      const encKey2Session = startOffsiteBackupSync(core, {
        computerName: "Laptop B",
        encrypt: true,
        keyRecord: key2,
      });

      expect(renamedSession.isJoined).toBe(false);
      expect(encKey1Session.isJoined).toBe(false);
      expect(encKey2Session.isJoined).toBe(false);
      expect(
        new Set([plainSession.id, renamedSession.id, encKey1Session.id, encKey2Session.id]).size,
      ).toBe(4);

      const [plainRes, renamedRes, enc1Res, enc2Res] = await Promise.all([
        plainSession.completionPromise,
        renamedSession.completionPromise,
        encKey1Session.completionPromise,
        encKey2Session.completionPromise,
      ]);
      expect(mismatchSpawns).toBe(4);
      expect(plainRes.copied).toContain(snap4.filename);
      expect(renamedRes.copied).toContain(snap4.filename);
      expect(enc1Res.copied.some((f) => f.endsWith(".sqlite.enc"))).toBe(true);
      expect(enc2Res.copied.some((f) => f.endsWith(".sqlite.enc"))).toBe(true);
      expect(existsSync(join(copiesDir, "Laptop B", snap4.filename))).toBe(true);
      expect(existsSync(join(copiesDir, "Laptop B", `${snap4.filename}.enc`))).toBe(true);
    } finally {
      core.close();
    }
  });

  it("syncs backups over the 200 MiB verification threshold in read-only fallback mode, rejects symlinked files/ dirs, and enforces maxFileBytes", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const largeCopiesDir = join(root, "large-copies");
    const symlinkCopiesDir = join(root, "symlink-copies");
    const outsideFilesDir = join(root, "outside-files");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(largeCopiesDir, { recursive: true });
    mkdirSync(symlinkCopiesDir, { recursive: true });
    mkdirSync(outsideFilesDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      core.createItem({ title: "Large DB sync item" });
      const snap = createSqliteBackup(core);
      addFile(core, { name: "small.txt", content: new TextEncoder().encode("small-ok") });
      addFile(core, { name: "oversize.bin", content: Buffer.alloc(256, 0x55) });

      // 1. Over-threshold read-only fallback in worker + maxFileBytes bound
      setOffsiteWorkerTestHooks({
        directives: {
          verifyCopyThresholdBytes: 1024,
          allowCowClone: false,
          maxFileBytes: 128,
        },
      });
      const res = await syncBackupsToOffsiteDir(core, {
        targetDir: largeCopiesDir,
        createIfMissing: true,
        computerName: "BigMac",
      });
      expect(res.copied).toEqual([snap.filename]);
      expect(res.copiedFiles).toBe(1);
      expect(res.failed).toHaveLength(1);
      expect(res.failed[0]?.error).toMatch(/maximum allowed size/i);

      // 2. Symlinked `<offsiteDir>/files` MUST be rejected before mkdir/writes
      if (process.platform !== "win32") {
        setOffsiteWorkerTestHooks(null);
        symlinkSync(outsideFilesDir, join(symlinkCopiesDir, "files"));
        await expect(
          syncBackupsToOffsiteDir(core, {
            targetDir: symlinkCopiesDir,
            createIfMissing: true,
            computerName: "SafeMac",
          }),
        ).rejects.toThrow(/symbolic link/i);
        expect(readdirSync(outsideFilesDir)).toEqual([]);
      }
    } finally {
      core.close();
    }
  });

  it("keeps healthy apply_encryption and slow-booting sync out of false stall state, blocks probes on stalled sync, and kills hung stage_backup workers", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const copiesDir = join(root, "copies");
    const stageDir = join(root, "stage");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(copiesDir, { recursive: true });
    mkdirSync(stageDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      const snap = createSqliteBackup(core);
      core.setBackupOffsiteConfig({ dir: copiesDir, autoCopy: true, computerName: "DeskMac" });
      await syncBackupsToOffsiteDir(core);

      // 1. Healthy multi-step apply_encryption past overlapStallMs must NOT trigger isOffsiteFolderHanging
      //    or cause getBackupOffsiteStatusAsync to falsely claim the folder isn't answering!
      const keyRecord = await createBackupKeyRecord("healthy-apply-password-123");
      const material = toWorkerEncryptionMaterial(keyRecord, "1.8.0");
      setOffsiteWorkerTestHooks({
        overlapStallMs: 60,
        directives: { applyEncryptionDelayMs: 320 },
      });

      const applyPromise = runOffsiteApplyEncryptionInWorker({
        dir: copiesDir,
        mode: "encrypt",
        encryption: material,
        dbPath: core.dbPath,
      });

      // Wait past overlapStallMs while apply_encryption is actively running
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
      expect(isOffsiteFolderHanging(copiesDir)).toBe(false);

      // Status probe with timeout shorter than remaining encryption time still sees folder as accessible!
      const statusDuringApply = await getBackupOffsiteStatusAsync(core, { timeoutMs: 80 });
      expect(statusDuringApply.destinationAccessible).toBe(true);
      expect(statusDuringApply.statusError).toBeUndefined();

      const applyRes = await applyPromise;
      expect(applyRes.encryptedBackups).toBe(1);
      expect(applyRes.failed).toEqual([]);
      await waitForFolderToClear(copiesDir);

      // 2. Slow worker boot (readyAtMs === null for > overlapStallMs): runOffsiteStatusInWorker must
      //    defer the overlap stall timer until worker boot finishes instead of falsely failing!
      setOffsiteWorkerTestHooks({
        bootDelayMs: 220,
        overlapStallMs: 60,
      });
      const slowBootSync = startOffsiteBackupSync(core);
      // Immediately query status while sync worker is still booting (`readyAtMs === null`)
      const statusDuringBoot = await getBackupOffsiteStatusAsync(core, { timeoutMs: 2_000 });
      expect(statusDuringBoot.destinationAccessible).toBe(true);
      expect(statusDuringBoot.statusError).toBeUndefined();
      await slowBootSync.completionPromise;
      await waitForFolderToClear(copiesDir);

      // 3. Stalled activeSync before accessibleConfirmed blocks overlapping probes (browse & stage_backup)
      //    without spawning additional workers onto the hung folder!
      let spawnsDuringHungSync = 0;
      setOffsiteWorkerTestHooks({
        overlapStallMs: 50,
        directives: { hangAccess: true },
        onSpawn: () => {
          spawnsDuringHungSync += 1;
        },
      });
      const hungSync = startOffsiteBackupSync(core, { timeoutMs: 3_000 });
      const stallDeadline = Date.now() + 2_000;
      while (!isOffsiteFolderHanging(copiesDir) && Date.now() < stallDeadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 15));
      }
      expect(isOffsiteFolderHanging(copiesDir)).toBe(true);
      expect(spawnsDuringHungSync).toBe(1);

      await expect(runOffsiteBrowseInWorker({ rawDir: copiesDir })).rejects.toThrow(
        /isn't answering/i,
      );
      await expect(
        runOffsiteStageBackupInWorker({
          rawDir: copiesDir,
          filename: `${snap.filename}.enc`,
          computerName: "DeskMac",
          stageDir,
          dbPath: core.dbPath,
        }),
      ).rejects.toThrow(/isn't answering/i);
      expect(spawnsDuringHungSync).toBe(1);

      // Cancel hung sync cleanly via a separate timeout/close
      core.close();
      await hungSync.completionPromise.catch(() => {});
      await waitForFolderToClear(copiesDir);

      // 4. Direct hung stage_backup worker times out cleanly and is SIGKILLed!
      let killedStagePid: number | undefined;
      setOffsiteWorkerTestHooks({
        directives: { hangAccess: true },
        onKill: ({ op, pid }) => {
          if (op === "stage_backup") killedStagePid = pid;
        },
      });
      await expect(
        runOffsiteStageBackupInWorker({
          rawDir: copiesDir,
          filename: `${snap.filename}.enc`,
          computerName: "DeskMac",
          stageDir,
          timeoutMs: 200,
        }),
      ).rejects.toThrow(/didn't respond in time/i);
      expect(killedStagePid).toBeDefined();
      await waitForFolderToClear(copiesDir);
    } finally {
      try {
        core.close();
      } catch {
        // Already closed above
      }
    }
  });
});
