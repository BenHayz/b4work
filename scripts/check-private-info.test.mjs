import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  findPrivateInfo,
  findPrivateInfoInGithubEvent,
  isPrivateFile,
  parseWords,
} from "./check-private-info.mjs";

// Bad examples are put together from pieces, so this file passes the check it tests.
const FAKE_USER = ["jane", "doe"].join("");
const DASH_MAC_USER = ["", "Users", FAKE_USER].join("-");
const DASH_LINUX_USER = ["", "home", FAKE_USER].join("-");
const ENCODED_MAC_USER = ["", "Users", FAKE_USER].join("%2F");
const REAL_EMAIL = ["jane.doe", "acme-widgets.com"].join("@");
const REAL_HOME = ["", "Users", FAKE_USER].join("/");
const REAL_LINUX_HOME = ["", "home", FAKE_USER].join("/");
const REAL_DASH_MAC = [
  "",
  "private",
  "tmp",
  "claude-504",
  `${DASH_MAC_USER}-Documents-b4work`,
].join("/");
const REAL_DASH_CLAUDE = ["~", ".claude", "projects", `${DASH_MAC_USER}-code`, "note.md"].join("/");
const REAL_DASH_LINUX = ["", "tmp", `${DASH_LINUX_USER}-code`].join("/");
const REAL_ENCODED_HOME = `vscode://file/${ENCODED_MAC_USER}%2Fcode`;
const REAL_TILDE_HOME = `~${FAKE_USER}/Documents`;
const GITHUB_TOKEN = `ghp_${"a1".repeat(18)}`;
const STRIPE_KEY = `${"sk_live_"}${"a1B2".repeat(6)}`;
const NPM_TOKEN = `${"npm_"}${"a1B2c3".repeat(6)}`;
const FAKE_JWT = `${"eyJ"}hbGciOiJIUzI1NiJ9.${"eyJ"}zdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`;
const SLACK_WEBHOOK = `https://${"hooks.slack.com"}/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX`;
const B4WORK_TOKEN = `${"b4w_"}${"a1b2".repeat(16)}`;
const URL_WITH_PASSWORD = `https://${"jordan"}:${"hunter2secret"}@${"mail.acme-widgets.com"}/inbox`;

describe("findPrivateInfo", () => {
  it.each([
    ["an email address", REAL_EMAIL, REAL_EMAIL],
    ["a home folder", `cd ${REAL_HOME}/code`, `home folder ${REAL_HOME}`],
    ["a Linux home folder", `cd ${REAL_LINUX_HOME}/code`, `home folder ${REAL_LINUX_HOME}`],
    ["a Windows home folder", ["C:", "Users", "janedoe"].join("\\"), "home folder"],
    ["a dash-encoded macOS agent path", REAL_DASH_MAC, `home folder ${DASH_MAC_USER}`],
    ["a dash-encoded Claude project path", REAL_DASH_CLAUDE, `home folder ${DASH_MAC_USER}`],
    ["a dash-encoded Linux agent path", REAL_DASH_LINUX, `home folder ${DASH_LINUX_USER}`],
    ["a percent-encoded home path", REAL_ENCODED_HOME, `home folder ${ENCODED_MAC_USER}`],
    [
      "a tilde home path",
      `open ${REAL_TILDE_HOME}`,
      `home folder ${REAL_TILDE_HOME.slice(0, -10)}`,
    ],
    ["a private key", ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "), "a private key"],
    [
      "a PGP private key block",
      ["-----BEGIN PGP", "PRIVATE KEY BLOCK-----"].join(" "),
      "a private key",
    ],
    ["a GitHub token", GITHUB_TOKEN, "a GitHub token"],
    ["an AI provider key", `sk-ant-${"a1".repeat(20)}`, "an AI provider key"],
    ["a Stripe key", STRIPE_KEY, "a Stripe key"],
    ["an npm token", NPM_TOKEN, "an npm token"],
    ["a JWT", FAKE_JWT, "a JWT"],
    ["a Slack webhook URL", SLACK_WEBHOOK, "a Slack webhook URL"],
    ["a Google key", `AIza${"a".repeat(35)}`, "a Google key"],
    ["an AWS key", `AKIA${"A1".repeat(8)}`, "an AWS key"],
    ["a B4Work token", B4WORK_TOKEN, "a B4Work token"],
    ["a URL with a password", URL_WITH_PASSWORD, "a password in a URL"],
  ])("finds %s", (_name, text, expected) => {
    const found = findPrivateInfo(`fine\n${text}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(2);
    expect(found[0].what).toContain(expected);
  });

  it("names keys and URL passwords without repeating the secret", () => {
    for (const secret of [
      GITHUB_TOKEN,
      STRIPE_KEY,
      NPM_TOKEN,
      FAKE_JWT,
      SLACK_WEBHOOK,
      B4WORK_TOKEN,
    ]) {
      expect(JSON.stringify(findPrivateInfo(secret))).not.toContain(secret);
    }
    const urlResult = JSON.stringify(findPrivateInfo(URL_WITH_PASSWORD));
    expect(urlResult).toContain("a password in a URL");
    expect(urlResult).not.toContain("hunter2secret");
  });

  it.each([
    "Write to alex@example.com, sam@mail.example or t@b4work.local",
    "git@github.com:someone/repo.git",
    "Signed-off-by: dependabot[bot] <support@github.com>",
    "Co-Authored-By: Some Agent <noreply@agent-company.com>",
    "Look in /Users/you/project, C:\\Users\\alex or /Users/alex.",
    "Look in /private/tmp/claude-504/-Users-alex-code or ~alex/Documents or %2FUsers%2Falex%2Fcode",
    "Use my-home-page or non-home-dir in CSS, ~30m estimate, ~sp1:custom",
    "http://127.0.0.1:4310@example.com/",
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
  it.each([
    ".env",
    "apps/server/.env.local",
    "prod.env",
    "state.sqlite",
    "a/b.token",
    "x.csv",
    "id_rsa",
    "keys/id_ed25519",
    "credentials.json",
    "config/service-account.json",
    ".npmrc",
    "secrets.yaml",
    "token.txt",
    "dump.sql",
    "email.password",
    "config/email.password",
    "smtp.password",
    ".password",
    "backup.sqlite.enc",
    "backups/2026-12-22.sqlite.enc",
    "a1b2c3d4.b4work-enc",
    "state.sqlite-journal",
  ])("refuses %s", (path) => expect(isPrivateFile(path)).toBe(true));

  it.each([
    ".env.example",
    "src/env.ts",
    "src/password.ts",
    "docs/email-password.md",
    "docs/tokens.md",
    "src/csv.ts",
    "package.json",
    "tests/fixtures/release-1.8.0.sql",
    "tests/fixtures/release-1.9.0.sql",
  ])("allows %s", (path) => expect(isPrivateFile(path)).toBe(false));
});

describe("findPrivateInfoInGithubEvent", () => {
  it("checks the PR branch name, title, and description", () => {
    const problems = findPrivateInfoInGithubEvent(
      {
        pull_request: {
          head: { ref: "feat/acme-widgets" },
          title: `Contact ${REAL_EMAIL}`,
          body: `Fine line\nPath: ${REAL_DASH_MAC}\n`,
        },
      },
      ["Acme Widgets"],
    );
    expect(problems).toEqual([
      'PR branch feat/acme-widgets: "Acme Widgets" from your private word list',
      `PR title: email address ${REAL_EMAIL}`,
      `PR description:2: home folder ${DASH_MAC_USER}`,
    ]);
  });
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

  function check(repo, words = join(repo, "no-list"), extraEnv = {}) {
    const script = fileURLToPath(new URL("./check-private-info.mjs", import.meta.url));
    const env = { ...process.env, B4WORK_PRIVATE_WORDS: words, ...extraEnv };
    if (!("GITHUB_EVENT_PATH" in extraEnv)) delete env.GITHUB_EVENT_PATH;
    if (!("GITHUB_HEAD_REF" in extraEnv)) delete env.GITHUB_HEAD_REF;
    if (!("GITHUB_REF_NAME" in extraEnv)) delete env.GITHUB_REF_NAME;
    return spawnSync(process.execPath, [script], {
      cwd: repo,
      encoding: "utf8",
      env,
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

  it("reads the messages of non-merge commits not on origin/main yet and gives git fetch advice", () => {
    const { repo, git } = makeRepo({ "a.md": "fine\n" });
    git("add", ".");
    git("commit", "-q", "-m", `Fix the path\n\nIt was ${REAL_HOME}/code`);
    const result = check(repo);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/commit [0-9a-f]+: home folder/);
    expect(result.stderr).toContain(`${REAL_HOME} (message)`);
    expect(result.stderr).toContain("git fetch");
  });

  it("ignores GitHub merge commits when scanning commit messages", () => {
    const { repo, git } = makeRepo({ "a.md": "fine\n" });
    const lists = mkdtempSync(join(tmpdir(), "b4work-private-words-"));
    folders.push(lists);
    writeFileSync(join(lists, "words.txt"), "acmeaccount\n");

    git("checkout", "-q", "-b", "topic");
    git("add", ".");
    git("commit", "-q", "-m", "Clean change");
    git("checkout", "-q", "main");
    git(
      "merge",
      "-q",
      "--no-ff",
      "topic",
      "-m",
      "Merge pull request #81 from acmeaccount/topic\n\nClean change",
    );

    const result = check(repo, join(lists, "words.txt"));
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("checks the current branch name locally and PR metadata from GITHUB_EVENT_PATH in CI", () => {
    const { repo, git } = makeRepo({ "a.md": "fine\n" });
    const lists = mkdtempSync(join(tmpdir(), "b4work-private-words-"));
    folders.push(lists);
    writeFileSync(join(lists, "words.txt"), "Acme Widgets\n");

    git("checkout", "-q", "-b", "feat/acme-widgets");
    const branchResult = check(repo, join(lists, "words.txt"));
    expect(branchResult.status).toBe(1);
    expect(branchResult.stderr).toContain("branch feat/acme-widgets:");

    git("checkout", "-q", "main");
    const eventPath = join(lists, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { ref: "feat/clean" },
          title: "Add Acme Widgets export",
          body: `See ${REAL_DASH_CLAUDE}`,
        },
      }),
    );
    const prResult = check(repo, join(lists, "words.txt"), { GITHUB_EVENT_PATH: eventPath });
    expect(prResult.status).toBe(1);
    expect(prResult.stderr).toContain("PR title:");
    expect(prResult.stderr).toContain(`PR description:1: home folder ${DASH_MAC_USER}`);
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

  it("checks symlinks (including dangling symlinks) for private file names, paths, and targets", () => {
    const { repo } = makeRepo({ "a.md": "Write to alex@example.com\n" });
    symlinkSync("a.md", join(repo, "clean-link.md"));
    expect(check(repo).status).toBe(0);

    const lists = mkdtempSync(join(tmpdir(), "b4work-private-words-"));
    folders.push(lists);
    writeFileSync(join(lists, "words.txt"), "Acme Widgets\n");

    symlinkSync("a.md", join(repo, "email.password"));
    symlinkSync("a.md", join(repo, REAL_EMAIL));
    symlinkSync(`${REAL_HOME}/notes.txt`, join(repo, "dangling-home-link"));
    symlinkSync("../backup.sqlite.enc", join(repo, "backup-link"));
    symlinkSync("../Acme Widgets/plan.md", join(repo, "client-link"));

    const result = check(repo, join(lists, "words.txt"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("email.password: data and key files don't belong in the repo");
    expect(result.stderr).toContain(`${REAL_EMAIL}: email address ${REAL_EMAIL} (name)`);
    expect(result.stderr).toMatch(
      new RegExp(
        `dangling-home-link: home folder (?:\\/Users\\/|[A-Za-z]:\\\\Users\\\\)${FAKE_USER} \\(symlink target\\)`,
      ),
    );
    expect(result.stderr).toContain("backup-link: symlink target points to a private file");
    expect(result.stderr).toContain(
      'client-link: "Acme Widgets" from your private word list (symlink target)',
    );
  });
});
