#!/usr/bin/env node
// Keeps personal details and keys out of this repo. Runs in `pnpm verify` and in CI.
//
// It reads every tracked or new file, plus the messages of commits that are not on origin/main yet.
// Your own names and clients go in a private list (one per line) that must stay out of the repo:
// ~/.config/b4work/private-words.txt, or the file named by B4WORK_PRIVATE_WORDS.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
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

const HOME_FOLDER =
  /(?:\/Users|\/home|[A-Za-z]:\\{1,2}Users)[/\\]{1,2}([A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?)/g;
const EXAMPLE_USERS = new Set(
  "alex dev example me name private runner sam secret secret-user shared test user username you".split(
    " ",
  ),
);

const KEYS = [
  ["a private key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40})/],
  ["an AI provider key", /\bsk-[A-Za-z0-9_-]{32}/],
  ["a Google key", /\b(?:AIza[A-Za-z0-9_-]{35}|GOCSPX-[A-Za-z0-9_-]{20})/],
  ["a Slack token", /\bxox[a-z]-[A-Za-z0-9-]{20}/],
  ["an AWS key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
];

const PRIVATE_FILE =
  /(?:^|\/)\.env(?!\.example$)(?:\.[^/]*)?$|\.(?:env|token|pem|key|p12|pfx|sqlite3?|sqlite-(?:shm|wal)|db|dump|bak|eml|mbox|csv|tsv|jsonl|xlsx|parquet)$/i;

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

/** Finds personal details and keys. Keys are named but never repeated, because CI logs are kept. */
export function findPrivateInfo(text, words = []) {
  const found = [];
  const wordPatterns = words.map((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [word, new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu")];
  });
  text.split("\n").forEach((line, index) => {
    const add = (what) => found.push({ line: index + 1, what });
    for (const [address, , domain] of line.matchAll(EMAIL)) {
      if (EXAMPLE_DOMAIN.test(domain) || SHARP_PICTURE.test(domain)) continue;
      if (!SERVICE_ADDRESS.test(address)) add(`email address ${address}`);
    }
    for (const [path, user] of line.matchAll(HOME_FOLDER)) {
      if (!EXAMPLE_USERS.has(user.toLowerCase())) add(`home folder ${path}`);
    }
    for (const [name, pattern] of KEYS) if (pattern.test(line)) add(name);
    for (const [word, pattern] of wordPatterns) {
      if (pattern.test(line)) add(`"${word}" from your private word list`);
    }
  });
  return found;
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function readWords() {
  const listPath =
    process.env.B4WORK_PRIVATE_WORDS ?? join(homedir(), ".config/b4work/private-words.txt");
  return existsSync(listPath) ? parseWords(readFileSync(listPath, "utf8")) : [];
}

/** Messages of commits not on origin/main yet, or null when this clone doesn't have that branch. */
function newCommits() {
  try {
    git("rev-parse", "--verify", "--quiet", "origin/main");
  } catch {
    return null;
  }
  return git("log", "-z", "--format=%h%n%B", "origin/main..HEAD")
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const newline = entry.indexOf("\n");
      return { id: entry.slice(0, newline), message: entry.slice(newline + 1) };
    });
}

function main() {
  process.chdir(git("rev-parse", "--show-toplevel").trim());
  const words = readWords();
  const problems = [];

  const paths = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    .split("\0")
    .filter((path) => path && existsSync(path) && lstatSync(path).isFile());
  for (const path of paths) {
    if (isPrivateFile(path)) {
      problems.push(`${path}: data and key files don't belong in the repo`);
      continue;
    }
    for (const { what } of findPrivateInfo(path, words)) problems.push(`${path}: ${what} (name)`);
    const content = readFileSync(path);
    if (content.includes(0)) continue; // Binary, such as an image.
    for (const { line, what } of findPrivateInfo(content.toString("utf8"), words)) {
      problems.push(`${path}:${line}: ${what}`);
    }
  }

  const commits = newCommits();
  for (const { id, message } of commits ?? []) {
    for (const { what } of findPrivateInfo(message, words)) {
      problems.push(`commit ${id}: ${what} (message)`);
    }
  }

  if (problems.length > 0) {
    console.error(`Private info check failed:\n${problems.map((p) => `  ${p}`).join("\n")}`);
    console.error("\nUse made-up examples such as alex@example.com or /Users/alex. See AGENTS.md.");
    process.exit(1);
  }
  const checked = [
    `files: ${paths.length}`,
    `new commit messages: ${commits ? commits.length : "not checked, no origin/main"}`,
    `private words: ${words.length}`,
  ];
  console.log(`Private info check passed (${checked.join("; ")}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
