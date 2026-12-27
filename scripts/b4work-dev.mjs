#!/usr/bin/env node
// Runs the `b4work` CLI from the source checkout against `.b4work/dev.sqlite` (the same dev
// database as `pnpm dev`), never touching the installed app's `~/.b4work` data or port 4310.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
const DEV_PORT = "4311";

/** Returns whether this invocation only prints help or version and needs no database. */
export function isMetadataInvocation(args) {
  if (args.length === 0) return true;
  const beforeDash = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (beforeDash.includes("--help") || beforeDash.includes("-h")) return true;
  const first = beforeDash[0];
  return first === "help" || first === "version" || first === "--version" || first === "-v";
}

/** Inspects CLI arguments before `--` for explicit DB/port targets and `--installed`. */
export function inspectDevArgs(args) {
  const beforeDash = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  let hasInstalled = false;
  let hasDbFlag = false;
  let hasPortFlag = false;
  let command = null;

  for (let i = 0; i < beforeDash.length; i += 1) {
    const arg = beforeDash[i];
    if (arg === "--installed") {
      hasInstalled = true;
      continue;
    }
    if (arg === "--db" || arg.startsWith("--db=")) {
      hasDbFlag = true;
      if (arg === "--db") i += 1;
      continue;
    }
    if (arg === "--port" || arg.startsWith("--port=")) {
      hasPortFlag = true;
      if (arg === "--port") i += 1;
      continue;
    }
    if (!command && !arg.startsWith("-")) {
      command = arg;
    }
  }
  return { command, hasInstalled, hasDbFlag, hasPortFlag };
}

/**
 * Prepares the environment for running `apps/server/src/cli.ts` via `pnpm b4work`.
 * Returns `{ ok: true, env }` or `{ ok: false, error }`.
 */
export function resolveDevCliEnv(args, { rootDir = DEFAULT_ROOT, env = process.env } = {}) {
  if (isMetadataInvocation(args)) {
    return { ok: true, env: { ...env } };
  }

  const { command, hasInstalled, hasDbFlag, hasPortFlag } = inspectDevArgs(args);
  const hasEnvDb = Boolean(env.B4WORK_DB_PATH?.trim());

  if (hasInstalled || hasDbFlag || hasEnvDb) {
    return { ok: true, env: { ...env } };
  }

  const devDbPath = join(rootDir, ".b4work", "dev.sqlite");
  if (!existsSync(devDbPath)) {
    return {
      ok: false,
      error: `No dev database at ${devDbPath} yet.\nRun "pnpm dev" first to create it, or pass --db <file> (or --installed to use the installed app's data).`,
    };
  }

  const nextEnv = { ...env, B4WORK_DB_PATH: devDbPath };
  // `serve` and `start` bind a port; default to the dev port (4311) instead of the installed port (4310).
  if ((command === "serve" || command === "start") && !hasPortFlag && !env.B4WORK_PORT?.trim()) {
    nextEnv.B4WORK_PORT = DEV_PORT;
  }
  return { ok: true, env: nextEnv };
}

/** Runs `apps/server/src/cli.ts` with dev-data isolation. Returns the exit code. */
export function runDevCli(
  args,
  {
    rootDir = DEFAULT_ROOT,
    env = process.env,
    cliPath = join(DEFAULT_ROOT, "apps/server/src/cli.ts"),
    stdio = "inherit",
    stderr = (msg) => process.stderr.write(`${msg}\n`),
  } = {},
) {
  const prepared = resolveDevCliEnv(args, { rootDir, env });
  if (!prepared.ok) {
    stderr(prepared.error);
    return 1;
  }
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    env: prepared.env,
    stdio,
    encoding: stdio === "pipe" ? "utf8" : undefined,
  });
  if (result.error) {
    stderr(result.error.message);
    return 1;
  }
  return result.status ?? 1;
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
  process.exit(runDevCli(process.argv.slice(2)));
}
