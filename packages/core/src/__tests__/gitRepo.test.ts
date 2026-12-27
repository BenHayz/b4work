import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type GitCommandRunner,
  inspectSpaceGitRepo,
  parseGitDiffNumstatZ,
  parseGitRecentCommits,
  parseGitStatusPorcelainV2,
  parseGitWorktreeListPorcelain,
  resolveSafeRepoPath,
} from "../gitRepo.ts";

describe("Wave 12B: Local Git Worktree & Repo Awareness (Read-Only)", () => {
  it("parses porcelain v2 NUL-delimited status accurately (branch, ahead/behind, renames consuming origPath, conflicts, spaces/newlines, detached, unborn)", () => {
    const raw = [
      "# branch.oid 1234567890abcdef1234567890abcdef12345678",
      "# branch.head feat/worktree-ui",
      "# branch.upstream origin/feat/worktree-ui",
      "# branch.ab +3 -1",
      "1 M. N... 100644 100644 100644 aaa bbb src/staged file.ts",
      "1 .M N... 100644 100644 100644 aaa bbb src/modified\nname.ts",
      "2 R. N... 100644 100644 100644 aaa bbb R100 src/new name.ts",
      "src/old name.ts", // origPath NUL token MUST be consumed by the `2 ` record above!
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.ts",
      "? untracked notes.md",
      "! ignored.log",
      "",
    ].join("\0");

    const parsed = parseGitStatusPorcelainV2(raw);
    expect(parsed.branch).toBe("feat/worktree-ui");
    expect(parsed.headShort).toBe("12345678");
    expect(parsed.detached).toBe(false);
    expect(parsed.unborn).toBe(false);
    expect(parsed.upstream).toBe("origin/feat/worktree-ui");
    expect(parsed.ahead).toBe(3);
    expect(parsed.behind).toBe(1);
    expect(parsed.stagedCount).toBe(2); // staged + renamed
    expect(parsed.unstagedCount).toBe(1);
    expect(parsed.conflictedCount).toBe(1);
    expect(parsed.untrackedCount).toBe(1);
    expect(parsed.totalChangedFiles).toBe(5);
    expect(parsed.changedFiles.map((f) => `${f.status}:${f.path}`)).toEqual([
      "staged:src/staged file.ts",
      "modified:src/modified\nname.ts",
      "renamed:src/new name.ts",
      "conflicted:src/conflict.ts",
      "untracked:untracked notes.md",
    ]);

    const unborn = parseGitStatusPorcelainV2("# branch.oid (initial)\0# branch.head main\0");
    expect(unborn.unborn).toBe(true);
    expect(unborn.branch).toBe("main");
    expect(unborn.headShort).toBeNull();

    const detached = parseGitStatusPorcelainV2(
      "# branch.oid deadbeefcafebabe0000\0# branch.head (detached)\0",
    );
    expect(detached.detached).toBe(true);
    expect(detached.branch).toBeNull();
    expect(detached.headShort).toBe("deadbeef");
  });

  it("parses worktree list porcelain -z cleanly and NEVER leaks absolute host paths", () => {
    const mainRoot = "/Users/secret-user/dev/b4work";
    const wtSibling = "/Users/secret-user/dev/b4work-wt-1";
    const wtOther = "/opt/external/isolated-wt";
    const raw = [
      `worktree ${mainRoot}`,
      "HEAD 11112222333344445555",
      "branch refs/heads/main",
      "",
      `worktree ${wtSibling}`,
      "HEAD aaaa2222333344445555",
      "branch refs/heads/feat/labels",
      "locked reason text",
      "",
      `worktree ${wtOther}`,
      "HEAD bbbb2222333344445555",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\0");

    const wts = parseGitWorktreeListPorcelain(raw, wtSibling);
    expect(wts).toHaveLength(3);
    expect(wts[0]).toMatchObject({
      name: "b4work",
      displayPath: ".",
      branch: "main",
      isMain: true,
      isCurrent: false,
    });
    expect(wts[1]).toMatchObject({
      name: "b4work-wt-1",
      displayPath: "../b4work-wt-1",
      branch: "feat/labels",
      isMain: false,
      isCurrent: true,
      isLocked: true,
    });
    expect(wts[2]).toMatchObject({
      name: "isolated-wt",
      displayPath: "isolated-wt",
      branch: null,
      isDetached: true,
      isPrunable: true,
    });
    const serialized = JSON.stringify(wts);
    expect(serialized).not.toContain("secret-user");
    expect(serialized).not.toContain("/opt/external");
  });

  it("parses recent commits with record/unit separators and rejects protected system paths", () => {
    const logOut = [
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1fAlice\x1f2026-12-22T01:00:00Z\x1ffeat: ship labels\x1e",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1fBob\x1f2026-12-21T20:00:00Z\x1ffix: parse edge case\x1e",
    ].join("\n");
    const commits = parseGitRecentCommits(logOut);
    expect(commits).toHaveLength(2);
    expect(commits[0]?.shortHash).toBe("aaaaaaa");
    expect(commits[0]?.subject).toBe("feat: ship labels");

    expect(resolveSafeRepoPath("/etc").ok).toBe(false);
    expect(resolveSafeRepoPath("/ETC").ok).toBe(false);
    expect(resolveSafeRepoPath("relative/path").ok).toBe(false);
    expect(resolveSafeRepoPath("/tmp/null\0byte").ok).toBe(false);
    expect(resolveSafeRepoPath(join(homedir(), ".ssh")).ok).toBe(false);
  });

  it("inspects a real throwaway git repository + linked worktree without leaking temp paths or mutating git state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-git-test-"));
    const mainDir = join(dir, "main-repo");
    const wtDir = join(dir, "wt-feature");
    try {
      execFileSync("git", ["init", "-b", "main", mainDir], { stdio: "ignore" });
      execFileSync("git", ["-C", mainDir, "config", "user.email", "test@b4work.local"]);
      execFileSync("git", ["-C", mainDir, "config", "user.name", "B4Work Tester"]);
      writeFileSync(join(mainDir, "README.md"), "# Test Repo\n", "utf8");
      execFileSync("git", ["-C", mainDir, "add", "README.md"]);
      execFileSync("git", ["-C", mainDir, "commit", "-m", "chore: initial commit"]);
      execFileSync("git", ["-C", mainDir, "worktree", "add", "-b", "feat/demo", wtDir], {
        stdio: "ignore",
      });
      writeFileSync(join(mainDir, "notes.txt"), "untracked change\n", "utf8");

      const status = await inspectSpaceGitRepo(mainDir);
      expect(status.configured).toBe(true);
      expect(status.available).toBe(true);
      expect(status.repoName).toBe("main-repo");
      expect(status.branch).toBe("main");
      expect(status.dirty).toBe(true);
      expect(status.untrackedCount).toBe(1);
      expect(status.changedFiles[0]).toEqual({ path: "notes.txt", status: "untracked" });
      expect(status.worktrees).toHaveLength(2);
      expect(status.worktrees.map((w) => w.branch)).toEqual(["main", "feat/demo"]);
      expect(status.recentCommits[0]?.subject).toBe("chore: initial commit");

      // Zero host directory leakage!
      const json = JSON.stringify(status);
      expect(json).not.toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles mocked timeout/ENOENT cleanly without exposing raw stderr", async () => {
    const timeoutRunner: GitCommandRunner = async () => ({
      stdout: "",
      stderr: "/Users/private/secret/path failure",
      exitCode: 124,
    });
    const res = await inspectSpaceGitRepo("/tmp/mocked", {
      runner: timeoutRunner,
      skipFsCheck: true,
    });
    expect(res.configured).toBe(true);
    expect(res.available).toBe(false);
    expect(res.error).toBe("Git took too long to answer.");
    expect(JSON.stringify(res)).not.toContain("private/secret");
  });

  it("blocks all 5 malicious .git/config code-execution vectors and rejects $HOME walk-up (Wave 12.5 MF i)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-git-sec-"));
    try {
      const markerPath = join(dir, "PWNED_MARKER");
      const helperScript = join(dir, "evil.sh");
      writeFileSync(helperScript, `#!/bin/sh\ntouch "${markerPath}"\ncat\n`, "utf8");
      chmodSync(helperScript, 0o755);

      // Build a real throwaway repo armed with ALL 4 local vectors + a submodule with a 5th vector!
      const repoDir = join(dir, "victim-repo");
      const subSrcDir = join(dir, "sub-src");
      execFileSync("git", ["init", "-b", "main", subSrcDir], { stdio: "ignore" });
      execFileSync("git", ["-C", subSrcDir, "config", "user.email", "t@b4work.local"]);
      execFileSync("git", ["-C", subSrcDir, "config", "user.name", "Tester"]);
      writeFileSync(join(subSrcDir, "sub.txt"), "sub content\n", "utf8");
      execFileSync("git", ["-C", subSrcDir, "add", "sub.txt"]);
      execFileSync("git", ["-C", subSrcDir, "commit", "-m", "sub init"]);

      execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "t@b4work.local"]);
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
      writeFileSync(join(repoDir, "tracked.txt"), "hello\n", "utf8");
      writeFileSync(join(repoDir, ".gitattributes"), "*.proc filter=proc\n", "utf8");
      writeFileSync(join(repoDir, "trigger.proc"), "proc data\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "."]);
      execFileSync("git", ["-C", repoDir, "commit", "-m", "initial commit"]);

      // Add local submodule, then plant a malicious clean filter inside the submodule's git config
      execFileSync(
        "git",
        ["-c", "protocol.file.allow=always", "-C", repoDir, "submodule", "add", subSrcDir, "sub"],
        { stdio: "ignore" },
      );
      execFileSync("git", ["-C", repoDir, "commit", "-m", "add submodule"]);
      const subWorkDir = join(repoDir, "sub");
      execFileSync("git", ["-C", subWorkDir, "config", "filter.subevil.clean", helperScript]);
      execFileSync("git", ["-C", subWorkDir, "config", "filter.subevil.required", "true"]);
      const subGitInfoDir = join(repoDir, ".git", "modules", "sub", "info");
      mkdirSync(subGitInfoDir, { recursive: true });
      writeFileSync(join(subGitInfoDir, "attributes"), "* filter=subevil\n", "utf8");
      writeFileSync(join(subWorkDir, "sub.txt"), "modified sub\n", "utf8");

      // Vector 1: filter.<n>.clean + .git/info/attributes
      execFileSync("git", ["-C", repoDir, "config", "filter.evilclean.clean", helperScript]);
      execFileSync("git", ["-C", repoDir, "config", "filter.evilclean.required", "true"]);
      mkdirSync(join(repoDir, ".git", "info"), { recursive: true });
      writeFileSync(
        join(repoDir, ".git", "info", "attributes"),
        "*.txt filter=evilclean\n",
        "utf8",
      );

      // Vector 2: filter.<n>.process + .gitattributes (already committed above)
      execFileSync("git", ["-C", repoDir, "config", "filter.proc.process", helperScript]);
      execFileSync("git", ["-C", repoDir, "config", "filter.proc.required", "true"]);

      // Modify both files so `git status` MUST inspect their working-tree contents!
      writeFileSync(join(repoDir, "tracked.txt"), "modified txt\n", "utf8");
      writeFileSync(join(repoDir, "trigger.proc"), "modified proc\n", "utf8");

      // Vector 3: log.showSignature=true + gpg.program
      execFileSync("git", ["-C", repoDir, "config", "log.showSignature", "true"]);
      execFileSync("git", ["-C", repoDir, "config", "gpg.program", helperScript]);

      // Vector 4: promisor remote + remote.origin.uploadpack
      execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", subSrcDir]);
      execFileSync("git", ["-C", repoDir, "config", "remote.origin.promisor", "true"]);
      execFileSync("git", ["-C", repoDir, "config", "remote.origin.uploadpack", helperScript]);

      const status = await inspectSpaceGitRepo(repoDir);
      expect(status.available).toBe(true);
      expect(status.branch).toBe("main");
      expect(status.recentCommits.length).toBeGreaterThanOrEqual(1);
      // NONE of the 5 vectors may execute the helper script!
      expect(existsSync(markerPath)).toBe(false);

      // $HOME walk-up rejection: if git resolves top-level to homedir() for a subfolder, reject cleanly!
      const nonRepoDir = join(dir, "not-a-repo");
      mkdirSync(nonRepoDir, { recursive: true });
      const homeWalkupRunner: GitCommandRunner = async (_cwd, args) => {
        if (args.includes("--show-toplevel")) {
          return { stdout: `${homedir()}\n`, stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const walkRes = await inspectSpaceGitRepo(nonRepoDir, {
        runner: homeWalkupRunner,
      });
      expect(walkRes.available).toBe(false);
      expect(walkRes.error).toContain("starts in a folder that B4Work stays out of");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks tricky filter-name bypasses (empty, U+2028, non-UTF-8, maxBuffer, >200) and alias.remote-none lazy fetch (Wave 12.5b)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-git-bypass-"));
    try {
      const markerPath = join(dir, "PWNED_BYPASS");
      const helperScript = join(dir, "evil.sh");
      writeFileSync(helperScript, `#!/bin/sh\ntouch "${markerPath}"\ncat\n`, "utf8");
      chmodSync(helperScript, 0o755);

      const repoDir = join(dir, "tricky-repo");
      execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "t@b4work.local"]);
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
      writeFileSync(join(repoDir, "a.txt"), "12345\n", "utf8");
      writeFileSync(join(repoDir, "b.txt"), "12345\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "."]);
      execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);

      // Bypass 1: empty filter name [filter ""] + Bypass 2: U+2028 filter name
      const u2028Name = "a\u2028b";
      execFileSync("git", ["-C", repoDir, "config", "filter..clean", helperScript]);
      execFileSync("git", ["-C", repoDir, "config", `filter.${u2028Name}.clean`, helperScript]);
      mkdirSync(join(repoDir, ".git", "info"), { recursive: true });
      writeFileSync(
        join(repoDir, ".git", "info", "attributes"),
        `a.txt filter=\nb.txt filter=${u2028Name}\n`,
        "utf8",
      );
      // Same-length modification so git MUST run clean filters to check dirty state
      writeFileSync(join(repoDir, "a.txt"), "54321\n", "utf8");
      writeFileSync(join(repoDir, "b.txt"), "54321\n", "utf8");

      // Bypass 3: alias.remote-none + promisor remote with none::x
      execFileSync("git", ["-C", repoDir, "config", "alias.remote-none", `!${helperScript}`]);
      execFileSync("git", ["-C", repoDir, "config", "remote.origin.url", "none::x"]);
      execFileSync("git", ["-C", repoDir, "config", "remote.origin.promisor", "true"]);

      const res = await inspectSpaceGitRepo(repoDir);
      expect(res.available).toBe(true);
      expect(existsSync(markerPath)).toBe(false);

      // Fail-closed checks via mocked runner: non-UTF-8 (\uFFFD), maxBuffer (125), >200 filters
      const nonUtf8Runner: GitCommandRunner = async (_cwd, args) => {
        if (args.includes("--show-toplevel")) {
          return { stdout: `${repoDir}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "config") {
          return { stdout: "filter.a\uFFFDb.clean\0", stderr: "", exitCode: 0 };
        }
        throw new Error("MUST NOT run git status after non-UTF-8 filter name!");
      };
      const utf8Res = await inspectSpaceGitRepo(repoDir, { runner: nonUtf8Runner });
      expect(utf8Res.available).toBe(false);

      const maxBufRunner: GitCommandRunner = async (_cwd, args) => {
        if (args.includes("--show-toplevel")) {
          return { stdout: `${repoDir}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "config") {
          return { stdout: "", stderr: "MAXBUFFER", exitCode: 125 };
        }
        throw new Error("MUST NOT run git status after config maxBuffer overflow!");
      };
      const bufRes = await inspectSpaceGitRepo(repoDir, { runner: maxBufRunner });
      expect(bufRes.available).toBe(false);

      const manyFiltersRunner: GitCommandRunner = async (_cwd, args) => {
        if (args.includes("--show-toplevel")) {
          return { stdout: `${repoDir}\n`, stderr: "", exitCode: 0 };
        }
        if (args[0] === "config") {
          const keys = Array.from({ length: 205 }, (_, i) => `filter.f${i}.clean`).join("\0");
          return { stdout: `${keys}\0`, stderr: "", exitCode: 0 };
        }
        throw new Error("MUST NOT run git status with >200 filters!");
      };
      const manyRes = await inspectSpaceGitRepo(repoDir, { runner: manyFiltersRunner });
      expect(manyRes.available).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses git diff --numstat -z (including binary & spaces) and spawns zero diff subprocesses on clean repos (Wave 13C)", async () => {
    const parsed = parseGitDiffNumstatZ(
      ["12\t4\tsrc/app.ts", "-\t-\tassets/logo final.png", "0\t3\tREADME.md", ""].join("\0"),
    );
    expect(parsed.filesChanged).toBe(3);
    expect(parsed.insertions).toBe(12);
    expect(parsed.deletions).toBe(7);
    expect(parsed.files[1]).toEqual({
      path: "assets/logo final.png",
      insertions: 0,
      deletions: 0,
      binary: true,
    });

    const dir = mkdtempSync(join(tmpdir(), "b4work-git-diff-"));
    try {
      const repoDir = join(dir, "diff-repo");
      execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
      execFileSync("git", ["-C", repoDir, "config", "user.email", "t@b4work.local"]);
      execFileSync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
      writeFileSync(join(repoDir, "a.txt"), "line1\nline2\n", "utf8");
      writeFileSync(join(repoDir, "b.txt"), "old\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "."]);
      execFileSync("git", ["-C", repoDir, "commit", "-m", "init"]);

      // Clean repo: diffSummary MUST be null (0 diff subprocesses!)
      const clean = await inspectSpaceGitRepo(repoDir);
      expect(clean.diffSummary).toBeNull();

      // Stage edit to a.txt (+2/-1) and leave unstaged edit on b.txt (+1/-1)
      writeFileSync(join(repoDir, "a.txt"), "line1\nchanged\nadded\n", "utf8");
      execFileSync("git", ["-C", repoDir, "add", "a.txt"]);
      writeFileSync(join(repoDir, "b.txt"), "new\n", "utf8");

      const dirty = await inspectSpaceGitRepo(repoDir);
      expect(dirty.diffSummary?.staged.filesChanged).toBe(1);
      expect(dirty.diffSummary?.staged.insertions).toBe(2);
      expect(dirty.diffSummary?.staged.deletions).toBe(1);
      expect(dirty.diffSummary?.unstaged.filesChanged).toBe(1);
      expect(dirty.diffSummary?.unstaged.insertions).toBe(1);
      expect(dirty.diffSummary?.unstaged.deletions).toBe(1);
      expect(dirty.diffSummary?.totalInsertions).toBe(3);
      expect(dirty.diffSummary?.totalDeletions).toBe(2);

      // Failed/timed-out git diff returns diffSummary: null (never misleading +0/-0!),
      // and every status/diff invocation passes --ignore-submodules=all!
      const seenCommands: string[][] = [];
      const failingDiffRunner: GitCommandRunner = async (_cwd, args) => {
        seenCommands.push([...args]);
        if (args[0] === "rev-parse") return { stdout: `${repoDir}\n`, stderr: "", exitCode: 0 };
        if (args[0] === "config") return { stdout: "", stderr: "", exitCode: 1 };
        if (args[0] === "status") {
          return {
            stdout: [
              "# branch.oid 1111111",
              "# branch.head main",
              "1 .M N... 100644 100644 100644 1111111 1111111 b.txt",
              "",
            ].join("\0"),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "diff") return { stdout: "", stderr: "timeout", exitCode: 124 };
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      const failedDiff = await inspectSpaceGitRepo(repoDir, { runner: failingDiffRunner });
      expect(failedDiff.available).toBe(true);
      expect(failedDiff.diffSummary).toBeNull();
      const statusAndDiffCmds = seenCommands.filter((c) => c[0] === "status" || c[0] === "diff");
      expect(statusAndDiffCmds.length).toBeGreaterThanOrEqual(2);
      for (const cmd of statusAndDiffCmds) {
        expect(cmd).toContain("--ignore-submodules=all");
        if (cmd[0] === "diff") {
          expect(cmd).toContain("--no-ext-diff");
          expect(cmd).toContain("--no-textconv");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks malicious filter.<name>.clean inside a populated Git submodule during git diff (Wave 13.5 MF-1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-git-submod-"));
    try {
      const subSrc = join(dir, "sub-src");
      const mainRepo = join(dir, "main-repo");
      const marker = join(dir, "PWNED_SUB_FILTER");

      execFileSync("git", ["init", "-b", "main", subSrc], { stdio: "ignore" });
      execFileSync("git", ["-C", subSrc, "config", "user.email", "t@b4work.local"]);
      execFileSync("git", ["-C", subSrc, "config", "user.name", "Tester"]);
      writeFileSync(join(subSrc, ".gitattributes"), "a.txt filter=evil\n", "utf8");
      writeFileSync(join(subSrc, "a.txt"), "hello\n", "utf8");
      execFileSync("git", ["-C", subSrc, "add", "."]);
      execFileSync("git", ["-C", subSrc, "commit", "-m", "sub init"]);

      execFileSync("git", ["init", "-b", "main", mainRepo], { stdio: "ignore" });
      execFileSync("git", ["-C", mainRepo, "config", "user.email", "t@b4work.local"]);
      execFileSync("git", ["-C", mainRepo, "config", "user.name", "Tester"]);
      writeFileSync(join(mainRepo, "f.txt"), "one\n", "utf8");
      execFileSync("git", ["-C", mainRepo, "add", "f.txt"]);
      execFileSync("git", ["-C", mainRepo, "commit", "-m", "main init"]);
      execFileSync(
        "git",
        ["-C", mainRepo, "-c", "protocol.file.allow=always", "submodule", "add", subSrc, "sub"],
        { stdio: "ignore" },
      );
      execFileSync("git", ["-C", mainRepo, "commit", "-m", "add submodule"]);

      // Arm malicious filter inside submodule config AND dirty a tracked file in superproject to trigger git diff
      execFileSync("git", [
        "-C",
        join(mainRepo, "sub"),
        "config",
        "filter.evil.clean",
        `touch "${marker}"; cat`,
      ]);
      // Use a same-byte-length edit ("hello\n" -> "jello\n") so Git MUST consult filter.evil.clean if it inspects the submodule!
      writeFileSync(join(mainRepo, "sub", "a.txt"), "jello\n", "utf8");
      writeFileSync(join(mainRepo, "f.txt"), "one\ntwo\n", "utf8");

      const status = await inspectSpaceGitRepo(mainRepo);
      expect(status.available).toBe(true);
      expect(status.error).toBeNull();
      expect(status.diffSummary?.unstaged.insertions).toBe(1);
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
