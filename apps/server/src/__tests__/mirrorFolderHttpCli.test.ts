import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { B4WorkCore, createSqliteBackup } from "@b4work/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");
const AUTH_TOKEN = "mirror-124-test-token-0123456789abcdef";
const CAN_TEST_POSIX_PERMS =
  process.platform !== "win32" && process.geteuid?.() !== 0 && process.getuid?.() !== 0;

function authHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${AUTH_TOKEN}`,
    "Content-Type": "application/json",
  };
}

describe("Markdown folder & backup folder HTTP/CLI validation (Issue #124)", () => {
  const tempDirs: string[] = [];
  const restoreModes: Array<{ path: string; mode: number }> = [];

  const makeTempDir = (prefix = "b4work-http-124-") => {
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

  it("returns 422 plain-language errors (never 500 Internal server error) on /api/mirror/export, /api/mirror/import, and /api/backups/offsite/sync", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "data");
    const fakeHome = join(root, "home");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    core.createPage({ title: "Daily Plan", contentMd: "Body" });
    core.createItem({ title: "Ship fix", description: "Check all cases" });
    createSqliteBackup(core);

    const app = createApp(core, { authToken: AUTH_TOKEN, backupHomeDir: fakeHome });

    const postJson = async (path: string, body: Record<string, unknown>) => {
      const res = await app.request(path, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        json: (await res.json()) as { error?: string; code?: string },
      };
    };

    try {
      const regularFile = join(root, "note.txt");
      writeFileSync(regularFile, "file", "utf8");
      const realDir = join(root, "real-folder");
      mkdirSync(realDir, { recursive: true });
      const linkDir = join(root, "link-folder");
      symlinkSync(realDir, linkDir);

      // Every row of #124's table (platform-independent cases) in BOTH Preview and Write files
      const exportCases: Array<{ dir: string; expected: string }> = [
        {
          dir: join(root, "Volumes", "Backup disk", "Notes"),
          expected:
            "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        },
        {
          dir: "my-notes",
          expected: "Use a full path to the folder, starting with / or ~.",
        },
        {
          dir: "~/Documnets/Notes",
          expected:
            "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        },
        {
          dir: "~/Library/CloudStorage/NoDrive/Notes",
          expected:
            "The folder above this one doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        },
        {
          dir: join(dbDir, "notes"),
          expected: "Choose a folder outside B4Work's own data folder.",
        },
        {
          dir: regularFile,
          expected: "That is a file, not a folder.",
        },
        {
          dir: linkDir,
          expected: "That folder is a link to another folder. Choose the real folder instead.",
        },
      ];

      for (const tc of exportCases) {
        for (const dryRun of [true, false]) {
          const out = await postJson("/api/mirror/export", { dir: tc.dir, dryRun });
          expect(out.status, `export dryRun=${dryRun} dir=${tc.dir}`).toBe(422);
          expect(out.json.code).toBe("VALIDATION");
          expect(out.json.error).toBe(tc.expected);
        }
      }

      // None of the missing parents were created and vault_mirror_dir was never remembered
      expect(existsSync(join(root, "Volumes"))).toBe(false);
      expect(existsSync(join(fakeHome, "Documnets"))).toBe(false);
      expect(existsSync(join(fakeHome, "Library", "CloudStorage", "NoDrive"))).toBe(false);
      expect(core.getVaultMirrorDir()).toBeNull();

      // Bring in changes (import) + preview return matching plain-language sentences
      const importCases: Array<{ dir: string; expected: string }> = [
        {
          dir: join(root, "Volumes", "Backup disk", "Notes"),
          expected:
            "That folder doesn't exist. Check the path, or make sure the disk or cloud drive is connected.",
        },
        {
          dir: "my-notes",
          expected: "Use a full path to the folder, starting with / or ~.",
        },
        {
          dir: join(dbDir, "notes"),
          expected: "Choose a folder outside B4Work's own data folder.",
        },
      ];

      for (const tc of importCases) {
        for (const dryRun of [true, false]) {
          const out = await postJson("/api/mirror/import", { dir: tc.dir, dryRun });
          expect(out.status, `import dryRun=${dryRun} dir=${tc.dir}`).toBe(422);
          expect(out.json.code).toBe("VALIDATION");
          expect(out.json.error).toBe(tc.expected);
        }
      }

      // POSIX permission rows: existing unwritable folder, new folder inside unwritable parent,
      // and off-site backup sync into a new folder inside an unwritable parent
      if (CAN_TEST_POSIX_PERMS) {
        const roFolder = join(root, "locked-folder");
        mkdirSync(roFolder, { recursive: true });
        chmodSync(roFolder, 0o555);
        restoreModes.push({ path: roFolder, mode: 0o755 });

        for (const dryRun of [true, false]) {
          const expRo = await postJson("/api/mirror/export", { dir: roFolder, dryRun });
          expect(expRo.status).toBe(422);
          expect(expRo.json.error).toBe(
            "B4Work can't write to that folder. Check its permissions, or choose another folder.",
          );

          const impRo = await postJson("/api/mirror/import", { dir: roFolder, dryRun });
          expect(impRo.status).toBe(422);
          expect(impRo.json.error).toBe(
            "B4Work can't write to that folder. Check its permissions, or choose another folder.",
          );

          const expNested = await postJson("/api/mirror/export", {
            dir: join(roFolder, "Notes"),
            dryRun,
          });
          expect(expNested.status).toBe(422);
          expect(expNested.json.error).toBe(
            "B4Work can't create a folder there. Check its permissions, or choose another folder.",
          );
        }

        // First configure a working off-site backup folder
        const workingBackupDir = join(root, "working-backups");
        const okSync = await postJson("/api/backups/offsite/sync", {
          dir: workingBackupDir,
          autoCopy: true,
        });
        expect(okSync.status).toBe(200);
        expect(core.getBackupOffsiteConfig().dir).toBe(workingBackupDir);

        // Now try switching to a new folder inside an unwritable parent -> 422 plain message, working folder preserved!
        const badNestedBackup = await postJson("/api/backups/offsite/sync", {
          dir: join(roFolder, "Backups"),
        });
        expect(badNestedBackup.status).toBe(422);
        expect(badNestedBackup.json.code).toBe("VALIDATION");
        expect(badNestedBackup.json.error).toBe(
          "B4Work can't create a folder there. Check its permissions, or choose another folder.",
        );
        expect(core.getBackupOffsiteConfig().dir).toBe(workingBackupDir);
      }
    } finally {
      core.close();
    }
  });

  it("allows relative paths in CLI `b4work mirror export|import notes` while refusing missing parents and B4Work's own data folder (even in --dry-run)", async () => {
    const root = makeTempDir("b4work-cli-124-");
    const dbDir = join(root, "data");
    const cwdDir = join(root, "workspace");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });
    const dbPath = join(dbDir, "state.sqlite");

    const seed = new B4WorkCore(dbPath);
    const page = seed.createPage({ title: "CLI Relative Note", contentMd: "Initial body" });
    seed.close();

    const runCli = async (cliArgs: string[], cwd = cwdDir) => {
      try {
        const res = await execFileAsync(process.execPath, [CLI_ENTRY, ...cliArgs], {
          cwd,
          env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "" },
        });
        return { code: 0, stdout: res.stdout, stderr: res.stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };

    // 1. Relative path dry-run works from cwd without creating the folder
    const dryRel = await runCli(["mirror", "export", "notes", "--dry-run", "--db", dbPath]);
    expect(dryRel.code).toBe(0);
    expect(existsSync(join(cwdDir, "notes"))).toBe(false);

    // 2. Relative path export creates `<cwd>/notes` and writes the page
    const expRel = await runCli(["mirror", "export", "notes", "--db", dbPath]);
    expect(expRel.code).toBe(0);
    const pagePath = join(
      cwdDir,
      "notes",
      "Spaces",
      "personal",
      "Pages",
      `cli-relative-note-${page.id.slice(0, 8)}.md`,
    );
    expect(existsSync(pagePath)).toBe(true);

    // 3. Relative path import brings back an edit cleanly
    writeFileSync(pagePath, `${readFileSync(pagePath, "utf8")}\nEdited in terminal.\n`, "utf8");
    const impRel = await runCli(["mirror", "import", "notes", "--db", dbPath]);
    expect(impRel.code).toBe(0);

    const checkCore = new B4WorkCore(dbPath);
    try {
      expect(checkCore.getPage(page.id)?.contentMd).toContain("Edited in terminal.");
    } finally {
      checkCore.close();
    }

    // 4. Relative path with missing parent is STILL refused without creating parent
    const badParent = await runCli(["mirror", "export", "no-such-parent/notes", "--db", dbPath]);
    expect(badParent.code).not.toBe(0);
    expect(badParent.stderr).toContain("The folder above this one doesn't exist.");
    expect(existsSync(join(cwdDir, "no-such-parent"))).toBe(false);

    // 5. B4Work's own data folder is refused in CLI BOTH in --dry-run and real mode
    const badDataDry = await runCli([
      "mirror",
      "export",
      join(dbDir, "notes"),
      "--dry-run",
      "--db",
      dbPath,
    ]);
    expect(badDataDry.code).not.toBe(0);
    expect(badDataDry.stderr).toContain("Choose a folder outside B4Work's own data folder.");

    const badDataReal = await runCli(["mirror", "export", join(dbDir, "notes"), "--db", dbPath]);
    expect(badDataReal.code).not.toBe(0);
    expect(badDataReal.stderr).toContain("Choose a folder outside B4Work's own data folder.");
  });
});
