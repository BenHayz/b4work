import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { createSqliteBackup, syncBackupsToOffsiteDir } from "../backup.ts";
import { B4WorkError } from "../errors.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";
import {
  describeFolderFsError,
  resolveSafeBackupCopyDir,
  resolveSafeMirrorDir,
  translateFolderFsError,
} from "../mirrorPaths.ts";

const CAN_TEST_POSIX_PERMS =
  process.platform !== "win32" && process.geteuid?.() !== 0 && process.getuid?.() !== 0;

describe("Markdown folder & backup folder validation (Issue #124)", () => {
  const tempDirs: string[] = [];
  const restoreModes: Array<{ path: string; mode: number }> = [];

  const makeTempDir = (prefix = "b4work-124-") => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const entry of restoreModes.splice(0).reverse()) {
      try {
        chmodSync(entry.path, entry.mode);
      } catch {
        // Ignore if already removed
      }
    }
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeWorkspace() {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const fakeHome = join(root, "home");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    const dbPath = join(dbDir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    core.createPage({ title: "Plan", contentMd: "Hello" });
    core.createItem({ title: "Task one", description: "Details" });
    return { root, dbDir, dbPath, fakeHome, core };
  }

  it("refuses unconnected disk, mistyped parent, relative path, missing cloud drive, and B4Work's own data folder in both Preview and Write files", () => {
    const { root, dbDir, fakeHome, core } = makeWorkspace();
    try {
      const missingDiskTarget = join(root, "Volumes", "Backup disk", "Notes");
      const mistypedParent = "~/Documnets/Notes";
      const missingCloudDrive = "~/Library/CloudStorage/NoDrive/Notes";
      const inDataDir = join(dbDir, "vault");

      // 1. Unconnected disk / missing parent -> rejected in Preview AND Write files, creates nothing
      for (const dryRun of [true, false]) {
        expect(() =>
          exportVaultMirror(core, missingDiskTarget, { dryRun, homeDir: fakeHome }),
        ).toThrow(
          "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        );
      }
      expect(existsSync(join(root, "Volumes"))).toBe(false);

      // 2. Relative path without allowRelative -> rejected in Preview AND Write files
      for (const dryRun of [true, false]) {
        expect(() => exportVaultMirror(core, "my-notes", { dryRun, homeDir: fakeHome })).toThrow(
          "Use a full path to the folder, starting with / or ~.",
        );
      }

      // 3. Mistyped parent ~/Documnets/Notes -> rejected in Preview AND Write files, does NOT create Documnets
      for (const dryRun of [true, false]) {
        expect(() =>
          exportVaultMirror(core, mistypedParent, { dryRun, homeDir: fakeHome }),
        ).toThrow(
          "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        );
      }
      expect(existsSync(join(fakeHome, "Documnets"))).toBe(false);

      // 4. Missing cloud drive ~/Library/CloudStorage/NoDrive/Notes -> rejected without creating NoDrive
      for (const dryRun of [true, false]) {
        expect(() =>
          exportVaultMirror(core, missingCloudDrive, { dryRun, homeDir: fakeHome }),
        ).toThrow(
          "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        );
      }
      expect(existsSync(join(fakeHome, "Library", "CloudStorage", "NoDrive"))).toBe(false);

      // 4b. Direct missing cloud mount root when ~/Library/CloudStorage exists -> still refused without creating local folder!
      mkdirSync(join(fakeHome, "Library", "CloudStorage"), { recursive: true });
      for (const dryRun of [true, false]) {
        expect(() =>
          exportVaultMirror(core, "~/Library/CloudStorage/NoDrive", { dryRun, homeDir: fakeHome }),
        ).toThrow(B4WorkError);
      }
      expect(existsSync(join(fakeHome, "Library", "CloudStorage", "NoDrive"))).toBe(false);

      // 5. B4Work's own data folder (exact and nested) -> refused in Preview, Write files, and setVaultMirrorDir
      for (const target of [dbDir, inDataDir]) {
        for (const dryRun of [true, false]) {
          expect(() => exportVaultMirror(core, target, { dryRun, homeDir: fakeHome })).toThrow(
            "Choose a folder outside B4Work's own data folder.",
          );
        }
        expect(() => core.setVaultMirrorDir(target, { homeDir: fakeHome })).toThrow(
          "Choose a folder outside B4Work's own data folder.",
        );
      }
      expect(existsSync(inDataDir)).toBe(false);

      // 6. Regular file, symlink root, home root, and system folder use the unified plain-language sentences
      const regularFile = join(root, "plain.txt");
      writeFileSync(regularFile, "not a folder", "utf8");
      const realDir = join(root, "real-notes");
      mkdirSync(realDir, { recursive: true });
      const symlinkDir = join(root, "link-notes");
      symlinkSync(realDir, symlinkDir);

      expect(() => exportVaultMirror(core, regularFile, { dryRun: true })).toThrow(
        "That is a file, not a folder.",
      );
      expect(() => exportVaultMirror(core, symlinkDir, { dryRun: true })).toThrow(
        "That folder is a link to another folder. Choose the real folder instead.",
      );
      expect(() => exportVaultMirror(core, "~", { dryRun: true, homeDir: fakeHome })).toThrow(
        "Choose a subfolder instead of your whole home folder.",
      );
      if (process.platform !== "win32") {
        expect(() => resolveSafeMirrorDir("/usr")).toThrow("B4Work can't use that system folder.");
        expect(() => resolveSafeBackupCopyDir("/usr")).toThrow(
          "B4Work can't copy backups into that system folder.",
        );
      }

      // 7. A new leaf folder inside an existing writable parent succeeds in Preview (without creating) and Write files (creating only the leaf)
      const validLeaf = join(fakeHome, "Documents", "B4Work-Vault");
      mkdirSync(join(fakeHome, "Documents"), { recursive: true });
      const preview = exportVaultMirror(core, "~/Documents/B4Work-Vault", {
        dryRun: true,
        homeDir: fakeHome,
      });
      expect(preview.dryRun).toBe(true);
      expect(preview.pagesWritten).toBe(1);
      expect(preview.itemsWritten).toBe(1);
      expect(existsSync(validLeaf)).toBe(false);

      const written = exportVaultMirror(core, "~/Documents/B4Work-Vault", { homeDir: fakeHome });
      expect(written.pagesWritten).toBe(1);
      expect(written.itemsWritten).toBe(1);
      expect(existsSync(validLeaf)).toBe(true);
    } finally {
      core.close();
    }
  });

  it("uses the same plain-language sentences for Bring in changes (import) and its preview", () => {
    const { root, dbDir, fakeHome, core } = makeWorkspace();
    try {
      const missingFolder = join(root, "Volumes", "Backup disk", "Notes");
      const regularFile = join(root, "plain.txt");
      writeFileSync(regularFile, "not a folder", "utf8");
      const realDir = join(root, "real-notes");
      mkdirSync(realDir, { recursive: true });
      const symlinkDir = join(root, "link-notes");
      symlinkSync(realDir, symlinkDir);

      for (const dryRun of [true, false]) {
        expect(() => importVaultMirror(core, missingFolder, { dryRun, homeDir: fakeHome })).toThrow(
          "That folder doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        );
        expect(() => importVaultMirror(core, "my-notes", { dryRun, homeDir: fakeHome })).toThrow(
          "Use a full path to the folder, starting with / or ~.",
        );
        expect(() => importVaultMirror(core, regularFile, { dryRun, homeDir: fakeHome })).toThrow(
          "That is a file, not a folder.",
        );
        expect(() => importVaultMirror(core, symlinkDir, { dryRun, homeDir: fakeHome })).toThrow(
          "That folder is a link to another folder. Choose the real folder instead.",
        );
        expect(() =>
          importVaultMirror(core, join(dbDir, "vault"), { dryRun, homeDir: fakeHome }),
        ).toThrow("Choose a folder outside B4Work's own data folder.");
      }
    } finally {
      core.close();
    }
  });

  it.skipIf(!CAN_TEST_POSIX_PERMS)(
    "refuses unwritable existing folders and new folders inside unwritable parents in Preview, Write files, Import, and Off-site backup sync",
    async () => {
      const { root, core } = makeWorkspace();
      const roFolder = join(root, "read-only-folder");
      const noAccessFolder = join(root, "no-access-folder");
      mkdirSync(roFolder, { recursive: true });
      mkdirSync(noAccessFolder, { recursive: true });
      chmodSync(roFolder, 0o555);
      restoreModes.push({ path: roFolder, mode: 0o755 });
      chmodSync(noAccessFolder, 0o000);
      restoreModes.push({ path: noAccessFolder, mode: 0o755 });

      try {
        // 1. Existing unwritable folder -> Preview & Write files & Import & Import preview
        for (const dryRun of [true, false]) {
          expect(() => exportVaultMirror(core, roFolder, { dryRun })).toThrow(
            "B4Work can't write to that folder. Check its permissions, or choose another folder.",
          );
          expect(() => importVaultMirror(core, roFolder, { dryRun })).toThrow(
            "B4Work can't write to that folder. Check its permissions, or choose another folder.",
          );
        }

        // 2. Unreadable existing folder -> Import & Import preview say can't read
        for (const dryRun of [true, false]) {
          expect(() => importVaultMirror(core, noAccessFolder, { dryRun })).toThrow(
            "B4Work can't read that folder. Check its permissions, or choose another folder.",
          );
        }

        // 3. New leaf folder inside an unwritable parent -> Preview & Write files
        const nestedNewMirror = join(roFolder, "Notes");
        for (const dryRun of [true, false]) {
          expect(() => exportVaultMirror(core, nestedNewMirror, { dryRun })).toThrow(
            "B4Work can't create a folder there. Check its permissions, or choose another folder.",
          );
        }

        // 4. Off-site backup sync into a new folder inside an unwritable parent -> VALIDATION error (never raw EACCES!)
        createSqliteBackup(core);
        const nestedNewBackup = join(roFolder, "Backups");
        try {
          await syncBackupsToOffsiteDir(core, {
            targetDir: nestedNewBackup,
            createIfMissing: true,
          });
          expect.unreachable("Expected syncBackupsToOffsiteDir to throw B4WorkError");
        } catch (err) {
          expect(err).toBeInstanceOf(B4WorkError);
          expect((err as B4WorkError).code).toBe("VALIDATION");
          expect((err as B4WorkError).message).toBe(
            "B4Work can't create a folder there. Check its permissions, or choose another folder.",
          );
        }

        // 5. Mid-write EACCES inside a writable vault root (unwritable Pages/ subfolder) -> translated plain-language STORAGE_ERROR naming the vault folder!
        const partialVault = join(root, "partial-vault");
        const lockedPages = join(partialVault, "Pages");
        mkdirSync(lockedPages, { recursive: true });
        chmodSync(lockedPages, 0o555);
        restoreModes.push({ path: lockedPages, mode: 0o755 });

        try {
          exportVaultMirror(core, partialVault);
          expect.unreachable("Expected exportVaultMirror to throw translated STORAGE_ERROR");
        } catch (err) {
          expect(err).toBeInstanceOf(B4WorkError);
          expect((err as B4WorkError).code).toBe("STORAGE_ERROR");
          expect((err as B4WorkError).message).toContain(partialVault);
          expect((err as B4WorkError).message).toMatch(/permission denied/i);
          expect((err as B4WorkError).message).not.toMatch(/\bEACCES\b/);
        }

        // 6. Mid-copy EACCES inside an off-site backup computer subfolder -> translated plain-language failure naming the folder!
        const partialOffsite = join(root, "partial-offsite");
        const lockedComp = join(partialOffsite, "TestMac");
        mkdirSync(lockedComp, { recursive: true });
        chmodSync(lockedComp, 0o555);
        restoreModes.push({ path: lockedComp, mode: 0o755 });

        const syncRes = await syncBackupsToOffsiteDir(core, {
          targetDir: partialOffsite,
          computerName: "TestMac",
          createIfMissing: true,
        });
        expect(syncRes.failed).toHaveLength(1);
        expect(syncRes.failed[0]?.error).toContain(partialOffsite);
        expect(syncRes.failed[0]?.error).toMatch(/permission denied/i);
        expect(syncRes.failed[0]?.error).not.toMatch(/\bEACCES\b/);
      } finally {
        core.close();
      }
    },
  );

  it("translates OS filesystem errors (EACCES, EPERM, EROFS, ENOSPC, EDQUOT, ENOENT, EIO) into plain-language sentences naming the folder", () => {
    const folder = "/Users/alex/Documents/B4Work-Vault";
    const mkErr = (code: string) => Object.assign(new Error(`${code}: raw os message`), { code });

    for (const [code, expectedPhrase] of [
      ["EACCES", "permission denied"],
      ["EPERM", "permission denied"],
      ["EROFS", "read-only"],
      ["ENOSPC", "no space left"],
      ["EDQUOT", "no space left"],
      ["ENOENT", "missing or the disk was disconnected"],
      ["EIO", "disk error"],
    ] as const) {
      const msg = describeFolderFsError(mkErr(code), folder, "write");
      expect(msg).not.toBeNull();
      expect(msg).toContain(folder);
      expect(msg?.toLowerCase()).toContain(expectedPhrase);
      expect(msg).not.toContain(code);

      const translated = translateFolderFsError(mkErr(code), folder, "read");
      expect(translated).toBeInstanceOf(B4WorkError);
      expect(translated.code).toBe("STORAGE_ERROR");
      expect(translated.message).toContain(folder);
      expect(translated.message).toContain("Couldn't read");
      expect(translated.message.toLowerCase()).toContain(expectedPhrase);
      expect(translated.message).not.toContain(code);
    }

    // Existing B4WorkErrors pass through untouched
    const existing = new B4WorkError("VALIDATION", "Keep exact sentence.");
    expect(translateFolderFsError(existing, folder, "write")).toBe(existing);
    expect(describeFolderFsError(new Error("Plain non-fs error"), folder, "write")).toBeNull();
  });
});
