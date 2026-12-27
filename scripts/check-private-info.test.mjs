import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findPrivateInfo, isPrivateFile, parseWords } from "./check-private-info.mjs";

// Bad examples are put together from pieces, so this file passes the check it tests.
const REAL_EMAIL = ["jane.doe", "acme-widgets.com"].join("@");
const REAL_HOME = ["", "Users", "janedoe"].join("/");
const REAL_LINUX_HOME = ["", "home", "janedoe"].join("/");
const GITHUB_TOKEN = `ghp_${"a1".repeat(18)}`;

describe("findPrivateInfo", () => {
  it.each([
    ["an email address", REAL_EMAIL, REAL_EMAIL],
    ["a home folder", `cd ${REAL_HOME}/code`, `home folder ${REAL_HOME}`],
    ["a Linux home folder", `cd ${REAL_LINUX_HOME}/code`, `home folder ${REAL_LINUX_HOME}`],
    ["a Windows home folder", ["C:", "Users", "janedoe"].join("\\"), "home folder"],
    ["a private key", ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "), "a private key"],
    ["a GitHub token", GITHUB_TOKEN, "a GitHub token"],
    ["an AI provider key", `sk-ant-${"a1".repeat(20)}`, "an AI provider key"],
    ["a Google key", `AIza${"a".repeat(35)}`, "a Google key"],
    ["an AWS key", `AKIA${"A1".repeat(8)}`, "an AWS key"],
  ])("finds %s", (_name, text, expected) => {
    const found = findPrivateInfo(`fine\n${text}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(2);
    expect(found[0].what).toContain(expected);
  });

  it("names a key without repeating it", () => {
    expect(JSON.stringify(findPrivateInfo(GITHUB_TOKEN))).not.toContain(GITHUB_TOKEN);
  });

  it.each([
    "Write to alex@example.com, sam@mail.example or t@b4work.local",
    "git@github.com:someone/repo.git",
    "Signed-off-by: dependabot[bot] <support@github.com>",
    "Co-Authored-By: Some Agent <noreply@agent-company.com>",
    "Look in /Users/you/project, C:\\Users\\alex or /Users/alex.",
    "import x from '@b4work/contracts'; // hono@4.6.1, @types/node@26.0.0",
    "GET /home and /Users",
    "icons/menuBarTemplate@2x.png",
    "const task-sk-list = 'risk-free'",
  ])("allows %s", (text) => {
    expect(findPrivateInfo(text)).toEqual([]);
  });

  it("finds words from the private list as whole words, in any case", () => {
    const words = parseWords("# clients\nAcme Widgets\n\n  Zed \n");
    expect(words).toEqual(["Acme Widgets", "Zed"]);
    expect(findPrivateInfo("made for ACME widgets, by zed.", words)).toHaveLength(2);
    expect(findPrivateInfo("zedboard, Acme", words)).toEqual([]);
  });
});

describe("isPrivateFile", () => {
  it.each([".env", "apps/server/.env.local", "prod.env", "state.sqlite", "a/b.token", "x.csv"])(
    "refuses %s",
    (path) => expect(isPrivateFile(path)).toBe(true),
  );
  it.each([".env.example", "src/env.ts", "docs/tokens.md", "src/csv.ts", "package.json"])(
    "allows %s",
    (path) => expect(isPrivateFile(path)).toBe(false),
  );
});

describe("the check itself", () => {
  const folders = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });

  function makeRepo(files) {
    const repo = mkdtempSync(join(tmpdir(), "b4work-private-info-"));
    folders.push(repo);
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
        encoding: "utf8",
      });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "start");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), content);
    }
    return { repo, git };
  }

  function check(repo, words = join(repo, "no-list")) {
    const script = fileURLToPath(new URL("./check-private-info.mjs", import.meta.url));
    return spawnSync(process.execPath, [script], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, B4WORK_PRIVATE_WORDS: words },
    });
  }

  it("passes a clean repo", () => {
    const { repo } = makeRepo({ "a.md": "Write to alex@example.com\n" });
    const result = check(repo);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("reads new files before they are committed, and says where the problem is", () => {
    const { repo } = makeRepo({ "docs/a.md": `ok\n${REAL_EMAIL}\n`, "rows.csv": "a,b\n" });
    const result = check(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`docs/a.md:2: email address ${REAL_EMAIL}`);
    expect(result.stderr).toContain("rows.csv: data and key files");
  });

  it("reads the messages of commits that are not on origin/main yet", () => {
    const { repo, git } = makeRepo({ "a.md": "fine\n" });
    git("add", ".");
    git("commit", "-q", "-m", `Fix the path\n\nIt was ${REAL_HOME}/code`);
    const result = check(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/commit [0-9a-f]+: home folder/);
    expect(result.stderr).toContain(`${REAL_HOME} (message)`);
  });

  it("uses the private word list, which stays outside the repo", () => {
    const { repo } = makeRepo({ "a.md": "Built for Acme Widgets\n" });
    const lists = mkdtempSync(join(tmpdir(), "b4work-private-words-"));
    folders.push(lists);
    writeFileSync(join(lists, "words.txt"), "acme widgets\n");
    expect(check(repo).status).toBe(0);
    const result = check(repo, join(lists, "words.txt"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('a.md:1: "acme widgets" from your private word list');
  });
});
