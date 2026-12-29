#!/usr/bin/env node
// Keeps personal details and keys out of this repo. Runs in `pnpm verify` and in CI.
//
// It reads every tracked or new file, the current branch name, the messages of non-merge commits
// not on origin/main yet, and (in GitHub Actions) the PR branch, title, and body from
// GITHUB_EVENT_PATH.
// Your own names and clients go in a private list (one per line) that must stay out of the repo:
// ~/.config/b4work/private-words.txt, or the file named by B4WORK_PRIVATE_WORDS.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const EMAIL = /([A-Za-z0-9._%+-]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;
// Domains reserved for examples and local use (RFC 2606 and 6762), so nobody's real address.
const EXAMPLE_DOMAIN =
  /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost|local)$/i;
const SERVICE_ADDRESS =
  /^(?:git@github\.com|support@github\.com|noreply@.+|.+@users\.noreply\.github\.com)$/i;
// Apple's name for a picture with twice as many pixels, such as icon@2x.png
const SHARP_PICTURE = /^[23]x\.png$/;

const URL_CREDENTIALS =
  /[a-z][a-z0-9+.-]*:\/\/([^/\s:@"'`<>]+):([^/\s@"'`<>]+)@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|\[?[0-9A-Fa-f:.]+\]?)/gi;

const HOME_FOLDER =
  /(?:\/Users|\/home|[A-Za-z]:\\{1,2}Users)[/\\]{1,2}([A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?)/g;
// Dash-encoded paths used by AI coding agents (e.g. /private/tmp/claude-504/-Users-alex-code).
const DASH_HOME_FOLDER =
  /(?:^|[/\\\s"'`([{=:])(-(?:Users|home)-([A-Za-z0-9](?:[A-Za-z0-9._]*[A-Za-z0-9])?))(?=-|[/\\\s"'`)\]},;:]|$)/g;
// Percent-encoded home folders (e.g. vscode://file/%2FUsers%2Falex%2Fcode).
const ENCODED_HOME_FOLDER =
  /(?:%2[fF](?:Users|home)%2[fF]|[A-Za-z]:%5[cC]Users%5[cC])([A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?)(?=%2[fF]|%5[cC]|[/\\\s"'`)\]}]|$)/g;
// Tilde-prefixed user home paths (e.g. ~alex/Documents).
const TILDE_HOME_FOLDER = /(?:^|[\s"'`([{=:,])(~([A-Za-z][A-Za-z0-9._-]{1,}))(?=\/)/g;

const EXAMPLE_USERS = new Set(
  "alex dev example me name private runner sam secret secret-user shared test user username you".split(
    " ",
  ),
);

const KEYS = [
  ["a private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40})/],
  ["an AI provider key", /\bsk-[A-Za-z0-9_-]{32}/],
  ["a Stripe key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/],
  ["a Slack webhook URL", /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/],
  ["a Google key", /\b(?:AIza[A-Za-z0-9_-]{35}|GOCSPX-[A-Za-z0-9_-]{20})/],
  ["a Slack token", /\bxox[a-z]-[A-Za-z0-9-]{20}/],
  ["an AWS key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["a B4Work token", /\bb4w_[0-9a-f]{64}\b/i],
];

const PRIVATE_FILE =
  /(?:^|\/)(?:\.env(?!\.example$)(?:\.[^/]*)?|\.npmrc|id_(?:rsa|ed25519|ecdsa|dsa)|credentials\.json|service[-_]account\.json|secrets\.(?:ya?ml|json)|tokens?\.txt|dump\.sql|email\.password)$|\.(?:env|token|password|pem|key|p12|pfx|sqlite3?(?:\.enc)?|sqlite3?-(?:shm|wal|journal)|b4work-enc|db|dump|bak|eml|mbox|csv|tsv|jsonl|xlsx|parquet)$/i;

/** True for files that hold data or keys and so never belong in the repo, whatever is in them. */
export function isPrivateFile(path) {
  return PRIVATE_FILE.test(path);
}

/** Reads a private word list: one word or phrase per line, `#` for comments. */
export function parseWords(text) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

/** Finds personal details and keys. Keys and passwords are named but never repeated, because CI logs are kept. */
export function findPrivateInfo(text, words = []) {
  const found = [];
  const wordPatterns = words.map((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [word, new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu")];
  });
  text.split("\n").forEach((line, index) => {
    const add = (what) => found.push({ line: index + 1, what });

    // Check URLs with embedded credentials first, and scrub them before scanning for email
    // addresses so passwords are never echoed into CI logs as `email address <password>@<host>`.
    const lineWithoutUrlCreds = line.replace(URL_CREDENTIALS, (_match, _user, _password, host) => {
      if (!EXAMPLE_DOMAIN.test(host)) add("a password in a URL");
      return " ";
    });

    for (const [address, , domain] of lineWithoutUrlCreds.matchAll(EMAIL)) {
      if (EXAMPLE_DOMAIN.test(domain) || SHARP_PICTURE.test(domain)) continue;
      if (!SERVICE_ADDRESS.test(address)) add(`email address ${address}`);
    }
    for (const [path, user] of line.matchAll(HOME_FOLDER)) {
      if (!EXAMPLE_USERS.has(user.toLowerCase())) add(`home folder ${path}`);
    }
    for (const [, path, user] of line.matchAll(DASH_HOME_FOLDER)) {
      if (!EXAMPLE_USERS.has(user.toLowerCase())) add(`home folder ${path}`);
    }
    for (const [path, user] of line.matchAll(ENCODED_HOME_FOLDER)) {
      if (!EXAMPLE_USERS.has(user.toLowerCase())) add(`home folder ${path}`);
    }
    for (const [, path, user] of line.matchAll(TILDE_HOME_FOLDER)) {
      if (!EXAMPLE_USERS.has(user.toLowerCase())) add(`home folder ${path}`);
    }
    for (const [name, pattern] of KEYS) if (pattern.test(line)) add(name);
    for (const [word, pattern] of wordPatterns) {
      if (pattern.test(line)) add(`"${word}" from your private word list`);
    }
  });
  return found;
}

function findPrivateInfoInBranch(branch, words = []) {
  const seen = new Set();
  const matches = [];
  const collect = (text) => {
    for (const item of findPrivateInfo(text, words)) {
      if (seen.has(item.what)) continue;
      seen.add(item.what);
      matches.push(item);
    }
  };
  collect(branch);
  // Git branch names cannot contain spaces, so multi-word private entries (like "Acme Widgets")
  // appear joined with `-`, `_`, or `/` (such as `feat/acme-widgets`).
  const spaced = branch.replace(/[-_/]+/g, " ");
  if (spaced !== branch) {
    for (const item of findPrivateInfo(spaced, words)) {
      if (item.what.includes("from your private word list") && !seen.has(item.what)) {
        seen.add(item.what);
        matches.push(item);
      }
    }
  }
  return matches;
}

/** Checks a GitHub Actions event payload (branch name, PR title, and PR body). */
export function findPrivateInfoInGithubEvent(event, words = []) {
  if (!event || typeof event !== "object") return [];
  const problems = [];
  const pr = event.pull_request;
  if (pr && typeof pr === "object") {
    if (typeof pr.head?.ref === "string" && pr.head.ref) {
      for (const { what } of findPrivateInfoInBranch(pr.head.ref, words)) {
        problems.push(`PR branch ${pr.head.ref}: ${what}`);
      }
    }
    if (typeof pr.title === "string" && pr.title) {
      for (const { what } of findPrivateInfo(pr.title, words)) {
        problems.push(`PR title: ${what}`);
      }
    }
    if (typeof pr.body === "string" && pr.body) {
      for (const { line, what } of findPrivateInfo(pr.body, words)) {
        problems.push(`PR description:${line}: ${what}`);
      }
    }
  }
  return problems;
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function readWords() {
  const listPath =
    process.env.B4WORK_PRIVATE_WORDS ?? join(homedir(), ".config/b4work/private-words.txt");
  return existsSync(listPath) ? parseWords(readFileSync(listPath, "utf8")) : [];
}

/**
 * Messages of non-merge commits not on origin/main yet, or null when this clone doesn't have
 * origin/main. Merge commits (such as GitHub's "Merge pull request #N from account/branch") are
 * skipped so merged PR titles from GitHub never trip a contributor's private word list.
 */
function newCommits() {
  try {
    git("rev-parse", "--verify", "--quiet", "origin/main");
  } catch {
    return null;
  }
  return git("log", "--no-merges", "-z", "--format=%h%n%B", "origin/main..HEAD")
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return { id: entry.slice(0, newline), message: entry.slice(newline + 1) };
    });
}

function currentBranches() {
  const names = new Set();
  try {
    const head = git("rev-parse", "--abbrev-ref", "HEAD").trim();
    if (head && head !== "HEAD") names.add(head);
  } catch {
    // Ignore when HEAD is unavailable
  }
  const ciBranch = process.env.GITHUB_HEAD_REF?.trim() || process.env.GITHUB_REF_NAME?.trim();
  if (ciBranch && ciBranch !== "HEAD" && !ciBranch.includes("/merge")) {
    names.add(ciBranch);
  }
  return [...names];
}

function readGithubEvent(eventPath) {
  if (!eventPath || !existsSync(eventPath)) return null;
  try {
    return JSON.parse(readFileSync(eventPath, "utf8"));
  } catch {
    return null;
  }
}

function statEntry(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function main() {
  process.chdir(git("rev-parse", "--show-toplevel").trim());
  const words = readWords();
  const problems = [];

  const entries = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    .split("\0")
    .filter(Boolean)
    .map((path) => ({ path, stat: statEntry(path) }))
    .filter(({ stat }) => stat && (stat.isFile() || stat.isSymbolicLink()));
  for (const { path, stat } of entries) {
    if (isPrivateFile(path)) {
      problems.push(`${path}: data and key files don't belong in the repo`);
      continue;
    }
    for (const { what } of findPrivateInfo(path, words)) problems.push(`${path}: ${what} (name)`);
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(path);
      if (isPrivateFile(target)) {
        problems.push(`${path}: symlink target points to a private file`);
      }
      for (const { what } of findPrivateInfo(target, words)) {
        problems.push(`${path}: ${what} (symlink target)`);
      }
      continue;
    }
    const content = readFileSync(path);
    if (content.includes(0)) continue; // Binary, such as an image.
    for (const { line, what } of findPrivateInfo(content.toString("utf8"), words)) {
      problems.push(`${path}:${line}: ${what}`);
    }
  }

  const branches = currentBranches();
  for (const branch of branches) {
    for (const { what } of findPrivateInfoInBranch(branch, words)) {
      problems.push(`branch ${branch}: ${what}`);
    }
  }

  const githubEvent = readGithubEvent(process.env.GITHUB_EVENT_PATH);
  if (githubEvent) {
    problems.push(...findPrivateInfoInGithubEvent(githubEvent, words));
  }

  let hasCommitProblem = false;
  const commits = newCommits();
  for (const { id, message } of commits ?? []) {
    for (const { what } of findPrivateInfo(message, words)) {
      hasCommitProblem = true;
      problems.push(`commit ${id}: ${what} (message)`);
    }
  }

  if (problems.length > 0) {
    console.error(`Private info check failed:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    if (hasCommitProblem) {
      console.error("\nIf a listed commit is already on GitHub's main, run `git fetch` first.");
    }
    console.error("\nUse made-up examples such as alex@example.com or /Users/alex. See AGENTS.md.");
    process.exit(1);
  }
  const checked = [
    `files: ${entries.length}`,
    `branches: ${branches.length}`,
    `new commit messages: ${commits ? commits.length : "not checked, no origin/main"}`,
    ...(githubEvent?.pull_request ? ["PR metadata: checked"] : []),
    `private words: ${words.length}`,
  ];
  console.log(`Private info check passed (${checked.join("; ")}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
