import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  formatDescription,
  formatReminder,
  parseCliArgs,
  parseGitHubRepo,
  reportCommitStatus,
  shouldSkipByEnv,
} from "./report-commit-status.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT_PATH = join(import.meta.dirname, "report-commit-status.mjs");
const SAMPLE_SHA = "1234567890abcdef1234567890abcdef12345678";
const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "b4work-status-script-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createRunner(handlers) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, args]);
    for (const [match, reply] of handlers) {
      if (match(command, args)) {
        return typeof reply === "function" ? reply(command, args) : reply;
      }
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };
  return { run, calls };
}

const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "", error: null });
const fail = (stderr = "", status = 1, error = null) => ({
  ok: false,
  status,
  stdout: "",
  stderr,
  error,
});

describe("report-commit-status script", () => {
  it("wires verify:all and test:desktop in package.json", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["verify:all"]).toMatch(
      /&& node scripts\/report-commit-status\.mjs verify:all$/,
    );
    expect(pkg.scripts["test:desktop"]).toMatch(
      /&& node scripts\/report-commit-status\.mjs desktop$/,
    );
  });

  it("parses GitHub origin remote URLs and rejects other remotes", () => {
    expect(parseGitHubRepo("https://github.com/example/b4work.git")).toEqual({
      owner: "example",
      repo: "b4work",
    });
    expect(parseGitHubRepo("https://github.com/example/b4work/")).toEqual({
      owner: "example",
      repo: "b4work",
    });
    expect(parseGitHubRepo("https://git@github.com/example-org/my.repo.git")).toEqual({
      owner: "example-org",
      repo: "my.repo",
    });
    expect(parseGitHubRepo("git@github.com:example/b4work.git")).toEqual({
      owner: "example",
      repo: "b4work",
    });
    expect(parseGitHubRepo("ssh://git@github.com:22/example/b4work.git")).toEqual({
      owner: "example",
      repo: "b4work",
    });

    expect(parseGitHubRepo("https://gitlab.com/example/b4work.git")).toBeNull();
    expect(parseGitHubRepo("https://github.com.example.com/example/b4work.git")).toBeNull();
    expect(parseGitHubRepo("/tmp/local-bare.git")).toBeNull();
    expect(parseGitHubRepo("https://github.com/example/b4work/extra")).toBeNull();
    expect(parseGitHubRepo("git@github.com:../b4work.git")).toBeNull();
    expect(parseGitHubRepo("")).toBeNull();
  });

  it("formats OS descriptions, reminders, and CLI flags", () => {
    expect(formatDescription("verify:all", { platform: "darwin", nodeVersion: "v22.18.0" })).toBe(
      "Passed on macOS with Node v22.18.0",
    );
    expect(formatDescription("desktop", { platform: "darwin", nodeVersion: "v26.0.0" })).toBe(
      "Desktop tests passed on macOS with Node v26.0.0",
    );
    expect(formatDescription("verify:all", { platform: "linux", nodeVersion: "v22.18.0" })).toBe(
      "Passed on Linux with Node v22.18.0",
    );
    expect(formatDescription("verify:all", { platform: "win32", nodeVersion: "v22.18.0" })).toBe(
      "Passed on Windows with Node v22.18.0",
    );
    expect(formatReminder("verify:all")).toBe(
      "Everything passed. Push your commit and run pnpm verify:all again, so that GitHub knows.",
    );
    expect(formatReminder("desktop")).toBe(
      "Desktop tests passed. Push your commit and run pnpm test:desktop again, so that GitHub knows.",
    );
    expect(parseCliArgs(["verify:all"])).toEqual({ context: "verify:all", description: undefined });
    expect(parseCliArgs(["desktop", "--description", "Custom summary"])).toEqual({
      context: "desktop",
      description: "Custom summary",
    });
  });

  it("skips silently when CI or B4WORK_SKIP_COMMIT_STATUS is set", () => {
    expect(shouldSkipByEnv({ CI: "true" })).toBe("ci");
    expect(shouldSkipByEnv({ CI: "1" })).toBe("ci");
    expect(shouldSkipByEnv({ GITHUB_ACTIONS: "true" })).toBe("ci");
    expect(shouldSkipByEnv({ B4WORK_SKIP_COMMIT_STATUS: "1" })).toBe("skip-env");
    expect(shouldSkipByEnv({ CI: "false", B4WORK_SKIP_COMMIT_STATUS: "0" })).toBeNull();

    for (const env of [{ CI: "true" }, { B4WORK_SKIP_COMMIT_STATUS: "1" }]) {
      const { run, calls } = createRunner([]);
      const out = [];
      const err = [];
      const res = reportCommitStatus("verify:all", {
        env,
        run,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      });
      expect(res.exitCode).toBe(0);
      expect(res.action).toBe("skipped");
      expect(calls).toEqual([]);
      expect(out).toEqual([]);
      expect(err).toEqual([]);
    }
  });

  it("skips silently without a GitHub origin remote or without authenticated gh", () => {
    const noOrigin = createRunner([[() => true, fail("fatal: No such remote 'origin'", 2)]]);
    const out1 = [];
    const err1 = [];
    expect(
      reportCommitStatus("verify:all", {
        env: {},
        run: noOrigin.run,
        stdout: (m) => out1.push(m),
        stderr: (m) => err1.push(m),
      }),
    ).toEqual({ exitCode: 0, action: "skipped", reason: "no-origin" });
    expect(out1).toEqual([]);
    expect(err1).toEqual([]);

    const nonGitHub = createRunner([
      [(cmd, args) => cmd === "git" && args[0] === "remote", ok("https://gitlab.com/a/b.git\n")],
    ]);
    expect(
      reportCommitStatus("verify:all", {
        env: {},
        run: nonGitHub.run,
        stdout: () => {},
        stderr: () => {},
      }),
    ).toEqual({ exitCode: 0, action: "skipped", reason: "non-github-origin" });
    expect(nonGitHub.calls).toHaveLength(1);

    const missingGh = createRunner([
      [
        (cmd, args) => cmd === "git" && args[0] === "remote",
        ok("https://github.com/example/b4work.git\n"),
      ],
      [
        (cmd, args) => cmd === "gh" && args[0] === "auth",
        fail("", null, new Error("spawnSync gh ENOENT")),
      ],
    ]);
    const out2 = [];
    const err2 = [];
    expect(
      reportCommitStatus("verify:all", {
        env: {},
        run: missingGh.run,
        stdout: (m) => out2.push(m),
        stderr: (m) => err2.push(m),
      }),
    ).toEqual({ exitCode: 0, action: "skipped", reason: "gh-unavailable" });
    expect(out2).toEqual([]);
    expect(err2).toEqual([]);
  });

  it("prints the exact reminder and exits 0 when the working tree is dirty", () => {
    for (const [context, expectedReminder] of [
      [
        "verify:all",
        "Everything passed. Push your commit and run pnpm verify:all again, so that GitHub knows.",
      ],
      [
        "desktop",
        "Desktop tests passed. Push your commit and run pnpm test:desktop again, so that GitHub knows.",
      ],
    ]) {
      const { run, calls } = createRunner([
        [
          (cmd, args) => cmd === "git" && args[0] === "remote",
          ok("git@github.com:example/b4work.git\n"),
        ],
        [(cmd, args) => cmd === "gh" && args[0] === "auth", ok("Logged in\n")],
        [(cmd, args) => cmd === "git" && args[0] === "status", ok(" M package.json\n")],
      ]);
      const out = [];
      const err = [];
      const res = reportCommitStatus(context, {
        env: {},
        run,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      });
      expect(res).toEqual({ exitCode: 0, action: "reminded", reason: "dirty" });
      expect(out).toEqual([expectedReminder]);
      expect(err).toEqual([]);
      expect(calls).toHaveLength(3);
    }
  });

  it("prints the exact reminder and exits 0 when HEAD is not on GitHub yet", () => {
    const { run, calls } = createRunner([
      [
        (cmd, args) => cmd === "git" && args[0] === "remote",
        ok("https://github.com/example/b4work.git\n"),
      ],
      [(cmd, args) => cmd === "gh" && args[0] === "auth", ok()],
      [(cmd, args) => cmd === "git" && args[0] === "status", ok("")],
      [(cmd, args) => cmd === "git" && args[0] === "rev-parse", ok(`${SAMPLE_SHA}\n`)],
      [
        (cmd, args) =>
          cmd === "gh" &&
          args[0] === "api" &&
          args.includes(`repos/example/b4work/commits/${SAMPLE_SHA}`),
        fail(`gh: No commit found for SHA: ${SAMPLE_SHA} (HTTP 422)`),
      ],
    ]);
    const out = [];
    const err = [];
    const res = reportCommitStatus("verify:all", {
      env: {},
      run,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    });

    expect(res).toEqual({ exitCode: 0, action: "reminded", reason: "unpushed", sha: SAMPLE_SHA });
    expect(out).toEqual([
      "Everything passed. Push your commit and run pnpm verify:all again, so that GitHub knows.",
    ]);
    expect(err).toEqual([]);
    expect(calls).toHaveLength(5);
  });

  it("posts the commit status via gh api when clean and pushed", () => {
    const { run, calls } = createRunner([
      [
        (cmd, args) => cmd === "git" && args[0] === "remote",
        ok("https://github.com/example/b4work.git\n"),
      ],
      [(cmd, args) => cmd === "gh" && args[0] === "auth", ok()],
      [(cmd, args) => cmd === "git" && args[0] === "status", ok("")],
      [(cmd, args) => cmd === "git" && args[0] === "rev-parse", ok(`${SAMPLE_SHA}\n`)],
      [
        (cmd, args) =>
          cmd === "gh" &&
          args[0] === "api" &&
          args[2] === `repos/example/b4work/commits/${SAMPLE_SHA}`,
        ok(),
      ],
      [
        (cmd, args) =>
          cmd === "gh" &&
          args[0] === "api" &&
          args[2] === `repos/example/b4work/statuses/${SAMPLE_SHA}`,
        ok(),
      ],
    ]);
    const out = [];
    const err = [];
    const res = reportCommitStatus("verify:all", {
      env: {},
      platform: "darwin",
      nodeVersion: "v22.18.0",
      run,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    });

    expect(res).toEqual({
      exitCode: 0,
      action: "reported",
      owner: "example",
      repo: "b4work",
      sha: SAMPLE_SHA,
      context: "verify:all",
      description: "Passed on macOS with Node v22.18.0",
    });
    expect(err).toEqual([]);
    expect(out).toEqual([
      'Reported "verify:all" status on example/b4work@1234567 (Passed on macOS with Node v22.18.0).',
    ]);
    expect(calls[5]).toEqual([
      "gh",
      [
        "api",
        "--silent",
        `repos/example/b4work/statuses/${SAMPLE_SHA}`,
        "-f",
        "state=success",
        "-f",
        "context=verify:all",
        "-f",
        "description=Passed on macOS with Node v22.18.0",
      ],
    ]);
  });

  it("warns without failing when posting to GitHub fails due to network or permissions", () => {
    const { run } = createRunner([
      [
        (cmd, args) => cmd === "git" && args[0] === "remote",
        ok("https://github.com/example/b4work.git\n"),
      ],
      [(cmd, args) => cmd === "gh" && args[0] === "auth", ok()],
      [(cmd, args) => cmd === "git" && args[0] === "status", ok("")],
      [(cmd, args) => cmd === "git" && args[0] === "rev-parse", ok(`${SAMPLE_SHA}\n`)],
      [
        (cmd, args) =>
          cmd === "gh" &&
          args[0] === "api" &&
          args[2] === `repos/example/b4work/commits/${SAMPLE_SHA}`,
        ok(),
      ],
      [
        (cmd, args) =>
          cmd === "gh" &&
          args[0] === "api" &&
          args[2] === `repos/example/b4work/statuses/${SAMPLE_SHA}`,
        fail("gh: Resource not accessible by integration (HTTP 403)"),
      ],
    ]);
    const out = [];
    const err = [];
    const res = reportCommitStatus("desktop", {
      env: {},
      platform: "darwin",
      nodeVersion: "v26.0.0",
      run,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
    });

    expect(res.exitCode).toBe(0);
    expect(res.action).toBe("warned");
    expect(res.reason).toBe("post-failed");
    expect(out).toEqual([]);
    expect(err[0]).toContain('could not report "desktop" status to GitHub');
    expect(err[0]).toContain("HTTP 403");
  });

  it("distinguishes offline unpushed commits from offline pushed commits when commit lookup errors", () => {
    // Offline + not on any origin/* branch -> friendly push reminder
    const offlineUnpushed = createRunner([
      [
        (cmd, args) => cmd === "git" && args[0] === "remote",
        ok("https://github.com/example/b4work.git\n"),
      ],
      [(cmd, args) => cmd === "gh" && args[0] === "auth", ok()],
      [(cmd, args) => cmd === "git" && args[0] === "status", ok("")],
      [(cmd, args) => cmd === "git" && args[0] === "rev-parse", ok(`${SAMPLE_SHA}\n`)],
      [
        (cmd, args) => cmd === "gh" && args[0] === "api",
        fail("error connecting to api.github.com"),
      ],
      [(cmd, args) => cmd === "git" && args[0] === "branch", ok("")],
    ]);
    const out1 = [];
    const err1 = [];
    const res1 = reportCommitStatus("verify:all", {
      env: {},
      run: offlineUnpushed.run,
      stdout: (m) => out1.push(m),
      stderr: (m) => err1.push(m),
    });
    expect(res1).toEqual({ exitCode: 0, action: "reminded", reason: "unpushed", sha: SAMPLE_SHA });
    expect(out1).toEqual([formatReminder("verify:all")]);
    expect(err1).toEqual([]);

    // Offline + already on origin/main -> non-fatal warning
    const offlinePushed = createRunner([
      [
        (cmd, args) => cmd === "git" && args[0] === "remote",
        ok("https://github.com/example/b4work.git\n"),
      ],
      [(cmd, args) => cmd === "gh" && args[0] === "auth", ok()],
      [(cmd, args) => cmd === "git" && args[0] === "status", ok("")],
      [(cmd, args) => cmd === "git" && args[0] === "rev-parse", ok(`${SAMPLE_SHA}\n`)],
      [
        (cmd, args) => cmd === "gh" && args[0] === "api",
        fail("error connecting to api.github.com"),
      ],
      [(cmd, args) => cmd === "git" && args[0] === "branch", ok("  origin/main\n")],
    ]);
    const out2 = [];
    const err2 = [];
    const res2 = reportCommitStatus("verify:all", {
      env: {},
      run: offlinePushed.run,
      stdout: (m) => out2.push(m),
      stderr: (m) => err2.push(m),
    });
    expect(res2.exitCode).toBe(0);
    expect(res2.action).toBe("warned");
    expect(out2).toEqual([]);
    expect(err2[0]).toContain("error connecting to api.github.com");
  });

  it("exits 0 silently as a real subprocess in a repo without a GitHub origin", () => {
    const repo = makeTempDir();
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const result = spawnSync(process.execPath, [SCRIPT_PATH, "verify:all"], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, CI: "", GITHUB_ACTIONS: "", B4WORK_SKIP_COMMIT_STATUS: "" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});
