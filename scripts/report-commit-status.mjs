#!/usr/bin/env node
// Reports a passing local check (such as `verify:all` or `desktop`) as a GitHub commit status for
// HEAD when the working tree is clean and HEAD is already pushed to `origin`.
//
// Designed to stay quiet and non-fatal outside GitHub, without `gh`, in CI, or while offline.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_DESCRIPTION_LENGTH = 140;
const COMMAND_TIMEOUT_MS = 15_000;

/** Parses a GitHub `origin` remote URL into `{ owner, repo }`, or `null` for other remotes. */
export function parseGitHubRepo(remoteUrl) {
  if (typeof remoteUrl !== "string") return null;
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  let path = null;
  const scpMatch = /^[^@\s/]+@github\.com:(.+)$/i.exec(trimmed);
  if (scpMatch) {
    path = scpMatch[1];
  } else if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== "github.com") return null;
      path = parsed.pathname.replace(/^\/+/, "");
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const normalized = path.replace(/\/+$/, "");
  const parts = normalized.split("/");
  if (parts.length !== 2) return null;

  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null;
  }
  if (!SAFE_SEGMENT.test(owner) || !SAFE_SEGMENT.test(repo)) return null;
  return { owner, repo };
}

/** Human-readable OS label for the commit status description. */
export function formatPlatform(platform = process.platform) {
  if (platform === "darwin") return "macOS";
  if (platform === "win32") return "Windows";
  if (platform === "linux") return "Linux";
  return platform;
}

/** Concise commit status summary (GitHub limits descriptions to 140 characters). */
export function formatDescription(
  context,
  { platform = process.platform, nodeVersion = process.version } = {},
) {
  const osName = formatPlatform(platform);
  const text =
    context === "desktop"
      ? `Desktop tests passed on ${osName} with Node ${nodeVersion}`
      : `Passed on ${osName} with Node ${nodeVersion}`;
  return text.length > MAX_DESCRIPTION_LENGTH
    ? `${text.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…`
    : text;
}

/** Helpful reminder when tests passed locally but cannot yet be reported on GitHub. */
export function formatReminder(context) {
  if (context === "verify:all") {
    return "Everything passed. Push your commit and run pnpm verify:all again, so that GitHub knows.";
  }
  if (context === "desktop") {
    return "Desktop tests passed. Push your commit and run pnpm test:desktop again, so that GitHub knows.";
  }
  return "Everything passed. Push your commit and run the check again, so that GitHub knows.";
}

/** Returns why reporting should be skipped based on environment variables, or `null`. */
export function shouldSkipByEnv(env = process.env) {
  const skipFlag = String(env.B4WORK_SKIP_COMMIT_STATUS ?? "")
    .trim()
    .toLowerCase();
  if (skipFlag === "1" || skipFlag === "true" || skipFlag === "yes") return "skip-env";

  const ciFlag = String(env.CI ?? "")
    .trim()
    .toLowerCase();
  const ghActions = String(env.GITHUB_ACTIONS ?? "")
    .trim()
    .toLowerCase();
  if (ciFlag === "1" || ciFlag === "true" || ghActions === "true") return "ci";

  return null;
}

/** Runs an external command without a shell and never throws on exit status or ENOENT. */
export function defaultRunCommand(command, args, { cwd, env, timeout = COMMAND_TIMEOUT_MS } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ?? null,
  };
}

function isCommitMissingError(result) {
  const combined = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;
  return /\bHTTP (?:404|422)\b|No commit found for SHA/i.test(combined);
}

function formatFailureReason(result) {
  const raw =
    result.error?.message ||
    result.stderr?.trim() ||
    result.stdout?.trim() ||
    `exit code ${result.status ?? "unknown"}`;
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? "unknown error";
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine;
}

/**
 * Reports a passing commit status to GitHub when appropriate.
 * Always returns `{ exitCode, action, ... }` (exitCode is 0 for all normal and non-fatal outcomes).
 */
export function reportCommitStatus(
  context,
  {
    env = process.env,
    cwd = process.cwd(),
    platform = process.platform,
    nodeVersion = process.version,
    description,
    run = defaultRunCommand,
    stdout = (line) => console.log(line),
    stderr = (line) => console.warn(line),
  } = {},
) {
  const cleanContext = typeof context === "string" ? context.trim() : "";
  if (!cleanContext) {
    stderr("Usage: node scripts/report-commit-status.mjs <context> [--description <text>]");
    return { exitCode: 1, action: "invalid-args" };
  }

  const skipReason = shouldSkipByEnv(env);
  if (skipReason) {
    return { exitCode: 0, action: "skipped", reason: skipReason };
  }

  const remoteRes = run("git", ["remote", "get-url", "origin"], { cwd, env });
  if (!remoteRes.ok) {
    return { exitCode: 0, action: "skipped", reason: "no-origin" };
  }
  const repoInfo = parseGitHubRepo(remoteRes.stdout);
  if (!repoInfo) {
    return { exitCode: 0, action: "skipped", reason: "non-github-origin" };
  }

  const authRes = run("gh", ["auth", "status"], { cwd, env });
  if (!authRes.ok) {
    return { exitCode: 0, action: "skipped", reason: "gh-unavailable" };
  }

  const gitStatusRes = run("git", ["status", "--porcelain"], { cwd, env });
  if (!gitStatusRes.ok) {
    return { exitCode: 0, action: "skipped", reason: "git-status-error" };
  }
  if (gitStatusRes.stdout.trim().length > 0) {
    stdout(formatReminder(cleanContext));
    return { exitCode: 0, action: "reminded", reason: "dirty" };
  }

  const headRes = run("git", ["rev-parse", "HEAD"], { cwd, env });
  const sha = headRes.stdout.trim();
  if (!headRes.ok || !SHA_PATTERN.test(sha)) {
    return { exitCode: 0, action: "skipped", reason: "no-head" };
  }

  const { owner, repo } = repoInfo;
  const commitRes = run("gh", ["api", "--silent", `repos/${owner}/${repo}/commits/${sha}`], {
    cwd,
    env,
  });
  if (!commitRes.ok) {
    if (isCommitMissingError(commitRes)) {
      stdout(formatReminder(cleanContext));
      return { exitCode: 0, action: "reminded", reason: "unpushed", sha };
    }
    const remoteBranchesRes = run(
      "git",
      ["branch", "-r", "--list", "origin/*", "--contains", sha],
      { cwd, env },
    );
    if (remoteBranchesRes.ok && remoteBranchesRes.stdout.trim().length === 0) {
      stdout(formatReminder(cleanContext));
      return { exitCode: 0, action: "reminded", reason: "unpushed", sha };
    }
    const reason = formatFailureReason(commitRes);
    stderr(`Warning: could not report "${cleanContext}" status to GitHub (${reason}).`);
    return { exitCode: 0, action: "warned", reason: "commit-check-failed", sha, error: reason };
  }

  const rawDescription =
    typeof description === "string" && description.trim()
      ? description.trim()
      : formatDescription(cleanContext, { platform, nodeVersion });
  const finalDescription =
    rawDescription.length > MAX_DESCRIPTION_LENGTH
      ? `${rawDescription.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…`
      : rawDescription;

  const postRes = run(
    "gh",
    [
      "api",
      "--silent",
      `repos/${owner}/${repo}/statuses/${sha}`,
      "-f",
      "state=success",
      "-f",
      `context=${cleanContext}`,
      "-f",
      `description=${finalDescription}`,
    ],
    { cwd, env },
  );
  if (!postRes.ok) {
    const reason = formatFailureReason(postRes);
    stderr(`Warning: could not report "${cleanContext}" status to GitHub (${reason}).`);
    return { exitCode: 0, action: "warned", reason: "post-failed", sha, error: reason };
  }

  stdout(
    `Reported "${cleanContext}" status on ${owner}/${repo}@${sha.slice(0, 7)} (${finalDescription}).`,
  );
  return {
    exitCode: 0,
    action: "reported",
    owner,
    repo,
    sha,
    context: cleanContext,
    description: finalDescription,
  };
}

/** Parses CLI arguments: `<context> [--description <text>]`. */
export function parseCliArgs(args) {
  let context = "";
  let description;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--description") {
      description = args[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--description=")) {
      description = arg.slice("--description=".length);
    } else if (!arg.startsWith("-") && !context) {
      context = arg;
    }
  }
  return { context, description };
}

export function isDirectRun(argvPath, moduleUrl = import.meta.url) {
  if (!argvPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(selfPath);
  } catch {
    return resolve(argvPath) === resolve(selfPath);
  }
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  const { context, description } = parseCliArgs(process.argv.slice(2));
  const result = reportCommitStatus(context, { description });
  process.exit(result.exitCode);
}
