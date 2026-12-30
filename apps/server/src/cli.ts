#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  B4WORK_VERSION,
  type BackupInfo,
  DEFAULT_DAEMON_PORT,
  formatByteSize,
  formatLocalMoment,
  ImportFormatSchema,
  type SpaceWithMeta,
  TrashEntityTypeSchema,
  type VaultMirrorExportResult,
  type VaultMirrorImportResult,
  type WorkspaceImportCommitResult,
  type WorkspaceImportPreview,
} from "@b4work/contracts";
import {
  describeImportDueTimeNote,
  describeImportInFileLines,
  describeImportSpaceRouting,
  describeImportUndatedCompletedNote,
} from "@b4work/contracts/importPreview";
import {
  B4WorkCore,
  buildWorkspaceJsonExport,
  buildWorkspaceMarkdownExport,
  classifyStorageError,
  commitWorkspaceImport,
  createSqliteBackup,
  exportVaultMirror,
  getBackupsDir,
  getFilesDir,
  importVaultMirror,
  inspectEncryptedHeaderSync,
  isB4WorkError,
  isValidBackupFilename,
  keyIdsMatch,
  listBackups,
  previewWorkspaceImport,
  readBackupKeyFile,
  restoreSqliteBackup,
  snapshotLiveSqliteDatabaseSync,
  verifySqliteBackup,
} from "@b4work/core";
import { assertNotInstalledFromCheckout, InstalledTargetBlockedError } from "./checkoutGuard.ts";
import { appCommands } from "./cli-app.ts";
import {
  runAddCommand,
  runCalendarExportCommand,
  runDoctorCommand,
  runDoneCommand,
  runFocusCommand,
  runHandoffCommand,
  runInboxCommand,
  runLogCommand,
  runPromptCommand,
  runProposalsCommand,
  runReplyCommand,
  runSearchCommand,
  runShowCommand,
  runTodayCommand,
  runTrashCommand,
  runUndoCommand,
  runWaitCommand,
} from "./cli-commands.ts";
import { runCyclesCommand } from "./cli-cycles.ts";
import { EMAIL_VALUE_FLAGS, runEmailCommand } from "./cli-email.ts";
import { runHabitsCommand } from "./cli-habits.ts";
import { helpText } from "./cli-help.ts";
import { runEditCommand, runListCommand, runProjectCommand } from "./cli-projects.ts";
import { type ProjectsSortBy, runProjectsCommand, runSpaceCommand } from "./cli-space.ts";
import { runUpdateCommand } from "./cli-update.ts";
import { createTerminalIo, httpJson, httpText, resolveCliConnection } from "./cliApi.ts";
import { findOwnDaemon, formatHttpHost, parseDaemonPort } from "./daemonDiscovery.ts";

const cliIo = createTerminalIo();
const print = (text: string) => cliIo.stdout(`${text}\n`);
const printErr = (text: string) => cliIo.stderr(`${text}\n`);

import { readPort } from "./install.ts";
import { isUsualDbPath, RELEASE_DIR, usualDbPath } from "./paths.ts";

let cliInstalledOptIn = false;
let lastCliDbPath: string | undefined;

class CliExitError extends Error {
  readonly code: number;
  constructor(code: number, message?: string) {
    super(message ?? "");
    this.code = code;
  }
}

function parseDaemonPortOrExit(raw: string | undefined, label: string): number | undefined {
  try {
    return parseDaemonPort(raw, label);
  } catch (err) {
    throw new CliExitError(1, err instanceof Error ? err.message : String(err));
  }
}

function lstatSafe(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Writes a private CLI output file atomically with `0600` permissions and `O_NOFOLLOW`,
 * creating parent directories cleanly and refusing to overwrite symlinks or directories.
 */
function writePrivateOutputFileAtomicSafe(outPath: string, content: string): string {
  const absOut = resolve(outPath);
  const existingBefore = lstatSafe(absOut);
  if (existingBefore) {
    if (existingBefore.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${absOut}`);
    }
    if (existingBefore.isDirectory()) {
      throw new Error(`Output path is a directory: ${absOut}`);
    }
  }
  const parentDir = dirname(absOut);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(parentDir, `.b4work-export-${randomUUID()}.tmp`);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(tmpPath, flags, 0o600);
  try {
    writeFileSync(fd, content, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    if (lstatSafe(absOut)?.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${absOut}`);
    }
    renameSync(tmpPath, absOut);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return absOut;
}

function isB4WorkJsonImport(format: string, content: string): boolean {
  if (format === "b4work_json") return true;
  if (format !== "auto") return false;
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    return (
      obj !== null &&
      typeof obj === "object" &&
      !Array.isArray(obj) &&
      (typeof obj.schemaVersion === "number" || typeof obj.b4workVersion === "string") &&
      Array.isArray(obj.items)
    );
  } catch {
    return false;
  }
}

/**
 * Opens a strictly read-isolated `B4WorkCore` for `--dry-run` CLI commands so the real SQLite
 * database file is NEVER opened, migrated, WAL-checkpointed, or mutated by a single byte!
 * Fails closed if an explicit `--db` or `B4WORK_DB_PATH` points to a non-existent file.
 */
function withDryRunCore<T>(dbPath: string, explicitDb: boolean, fn: (core: B4WorkCore) => T): T {
  if (explicitDb && !existsSync(dbPath)) {
    throw new CliExitError(1, `Database file not found: ${dbPath}`);
  }
  if (!existsSync(dbPath)) {
    const core = new B4WorkCore(":memory:");
    try {
      return fn(core);
    } finally {
      core.close();
    }
  }
  const snapDir = mkdtempSync(join(tmpdir(), "b4work-dryrun-"));
  const snapDb = join(snapDir, "state.sqlite");
  try {
    snapshotLiveSqliteDatabaseSync(dbPath, snapDb, { fallbackToRawCopyOnCorrupt: false });
    const core = new B4WorkCore(snapDb, { filesDir: getFilesDir(dbPath) });
    try {
      return fn(core);
    } finally {
      core.close();
    }
  } finally {
    rmSync(snapDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Reads a backup encryption password safely without leaking it into `argv` or echoing it in a TTY.
 * Supports `--password-file <path>` (`-` for stdin), `--password-stdin`, piped stdin, or a raw-mode
 * non-echoing terminal prompt.
 */
async function readBackupPasswordForCli(options: {
  passwordFile?: string;
  passwordStdin?: boolean;
}): Promise<string> {
  if (options.passwordFile !== undefined) {
    const raw =
      options.passwordFile === "-"
        ? await readStdinText()
        : readFileSync(resolve(options.passwordFile), "utf8");
    const password = raw.replace(/\r?\n$/, "");
    if (!password) {
      throw new CliExitError(1, "The password file is empty.");
    }
    return password;
  }

  if (options.passwordStdin || !process.stdin.isTTY) {
    const raw = await readStdinText();
    const firstLine = raw.split(/\r?\n/)[0] ?? "";
    if (!firstLine) {
      throw new CliExitError(
        1,
        "This backup is encrypted. Run in a terminal to enter the password, or pass --password-file <file>.",
      );
    }
    return firstLine;
  }

  // Interactive TTY: read without echoing characters
  return new Promise<string>((resolvePassword, rejectPassword) => {
    const stdin = process.stdin;
    process.stderr.write("Backup password: ");
    const hadRawMode = typeof stdin.setRawMode === "function";
    if (hadRawMode) stdin.setRawMode(true);
    stdin.resume();
    let chars = "";

    const cleanup = () => {
      stdin.removeListener("data", onData);
      if (hadRawMode) {
        try {
          stdin.setRawMode(false);
        } catch {
          // ignore
        }
      }
      stdin.pause();
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          rejectPassword(new CliExitError(130, "Canceled."));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stderr.write("\n");
          if (!chars) {
            rejectPassword(new CliExitError(1, "No password entered."));
          } else {
            resolvePassword(chars);
          }
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (chars.length > 0) {
            chars = chars.slice(0, -1);
          }
          continue;
        }
        if (ch >= " ") {
          chars += ch;
        }
      }
    };

    stdin.on("data", onData);
  });
}

function parseFlagsAndPositionals(
  args: readonly string[],
  commandName: string,
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { flags: Map<string, string>; bools: Set<string>; positionals: string[] } {
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const positionals: string[] = [];
  let endOfOptions = false;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!endOfOptions && arg === "--") {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith("-")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flagName = arg.slice(0, eqIdx);
        if (valueFlags.has(flagName)) {
          const val = arg.slice(eqIdx + 1);
          if (!val.trim()) {
            throw new CliExitError(1, `Flag ${flagName} requires a non-empty value`);
          }
          if (flags.has(flagName)) {
            throw new CliExitError(1, `Duplicate flag for ${commandName}: ${flagName}`);
          }
          flags.set(flagName, val);
          continue;
        }
        throw new CliExitError(1, `Unknown flag for ${commandName}: ${flagName}`);
      }
      if (valueFlags.has(arg)) {
        if (i + 1 >= args.length) {
          throw new CliExitError(1, `Missing value for ${arg}`);
        }
        const val = args[i + 1] ?? "";
        if (!val.trim()) {
          throw new CliExitError(1, `Flag ${arg} requires a non-empty value`);
        }
        if (val.startsWith("-")) {
          throw new CliExitError(
            1,
            `Flag ${arg} requires a value, got "${val}". Use ${arg}=${val} to pass a literal value starting with "-".`,
          );
        }
        if (flags.has(arg)) {
          throw new CliExitError(1, `Duplicate flag for ${commandName}: ${arg}`);
        }
        flags.set(arg, val);
        i += 1;
        continue;
      }
      if (arg === "--installed") {
        bools.add("--installed");
        cliInstalledOptIn = true;
        continue;
      }
      if (boolFlags.has(arg)) {
        bools.add(arg);
        continue;
      }
      throw new CliExitError(1, `Unknown flag for ${commandName}: ${arg}`);
    }
    positionals.push(arg);
  }

  return { flags, bools, positionals };
}

function buildCliConnArgs(flags: ReadonlyMap<string, string>) {
  const cliDb = flags.get("--db")?.trim();
  const cliPortRaw = flags.get("--port")?.trim();
  const cliHost = flags.get("--host")?.trim();
  const envUrl = process.env.B4WORK_URL?.trim() || undefined;
  const envHost = process.env.B4WORK_HOST?.trim() || undefined;
  const envPortRaw = process.env.B4WORK_PORT?.trim() || undefined;
  const envDb = process.env.B4WORK_DB_PATH?.trim() || undefined;

  const dbPath = resolve(cliDb ?? envDb ?? usualDbPath());
  lastCliDbPath = dbPath;
  const hasCliHostOrPort = Boolean(cliHost || cliPortRaw);
  // Explicit `--db` without explicit `--host`/`--port` deterministically targets that SQLite file
  // and must not be silently redirected by ambient `B4WORK_URL`, `B4WORK_HOST`, or `B4WORK_PORT`.
  const ignoreAmbientHttpEnv = Boolean(cliDb) && !hasCliHostOrPort;
  const host = ignoreAmbientHttpEnv ? undefined : (cliHost ?? envHost);
  const rawPort = ignoreAmbientHttpEnv ? undefined : (cliPortRaw ?? envPortRaw);
  const parsedPort =
    rawPort !== undefined
      ? parseDaemonPortOrExit(rawPort, cliPortRaw !== undefined ? "--port" : "B4WORK_PORT")
      : undefined;
  const port = parsedPort !== undefined ? String(parsedPort) : undefined;
  const effectiveEnvUrl = hasCliHostOrPort || ignoreAmbientHttpEnv ? undefined : envUrl;
  const explicitHttpTarget = ignoreAmbientHttpEnv
    ? false
    : Boolean(hasCliHostOrPort || effectiveEnvUrl || port || host);

  assertNotInstalledFromCheckout({
    dbPath,
    host,
    port,
    url: effectiveEnvUrl,
    installed: cliInstalledOptIn,
  });

  return {
    dbPath,
    explicitDbFlag: Boolean(cliDb || envDb),
    directSqliteOnly: Boolean(cliDb),
    host,
    port,
    explicitHttpTarget,
    preferHostPortOverEnvUrl: hasCliHostOrPort,
    envUrl: effectiveEnvUrl,
    envToken: process.env.B4WORK_TOKEN,
  };
}

/** What each command for B4Work itself accepts, after its name. */
const APP_FLAGS = {
  install: { values: ["--port"], switches: ["--no-open"] },
  uninstall: { values: [], switches: [] },
  start: { values: ["--db"], switches: ["--no-wait"] },
  stop: { values: ["--db"], switches: [] },
  restart: { values: ["--db"], switches: [] },
  open: { values: ["--db"], switches: [] },
  status: { values: ["--db", "--port", "--host"], switches: ["--json"] },
} satisfies Record<string, { values: string[]; switches: string[] }>;

function readPortFlag(flags: ReadonlyMap<string, string>): number | undefined {
  const port = flags.get("--port");
  if (port === undefined) return undefined;
  return parseDaemonPortOrExit(port, "--port");
}

async function runAppCommand(name: keyof typeof APP_FLAGS, args: readonly string[]): Promise<void> {
  const { values, switches } = APP_FLAGS[name];
  const { flags, bools, positionals } = parseFlagsAndPositionals(
    args,
    name,
    new Set(values),
    new Set(switches),
  );
  if (positionals.length > 0) {
    throw new CliExitError(1, `Unexpected arguments for ${name}: ${positionals.join(" ")}`);
  }
  if (name === "install" && !RELEASE_DIR) {
    throw new CliExitError(
      1,
      "This is the source code. Install a release of it with: pnpm install:app",
    );
  }
  const conn = buildCliConnArgs(flags);
  const port = readPortFlag(flags);
  const app = appCommands(conn.dbPath);

  if (name === "install") return app.install({ port, open: !bools.has("--no-open") });
  if (name === "start" || name === "restart") {
    const startPort =
      parseDaemonPortOrExit(process.env.B4WORK_PORT, "B4WORK_PORT") ??
      readPort(dirname(conn.dbPath));
    assertNotInstalledFromCheckout({
      dbPath: conn.dbPath,
      port: startPort,
      host: conn.host,
      installed: cliInstalledOptIn,
    });
    if (cliInstalledOptIn) process.env.B4WORK_ALLOW_INSTALLED = "1";
    return name === "start" ? app.start({ wait: !bools.has("--no-wait") }) : app.restart();
  }
  if (name !== "status") return app[name]();

  const json = bools.has("--json");
  if (conn.explicitDbFlag && !existsSync(conn.dbPath)) {
    const error = `Database file not found: ${conn.dbPath}`;
    if (!json) throw new CliExitError(1, error);
    console.log(JSON.stringify({ online: false, dbPath: conn.dbPath, error }, null, 2));
    process.exit(1);
  }
  const address = `http://${formatHttpHost(conn.host ?? "127.0.0.1")}:${conn.port ?? DEFAULT_DAEMON_PORT}`;
  const url = conn.explicitHttpTarget ? (conn.envUrl ?? address).replace(/\/+$/, "") : undefined;
  if (!(await app.status({ json, url }))) process.exit(1);
}

async function main(): Promise<void> {
  cliInstalledOptIn = false;
  let args = process.argv.slice(2);
  if (args[0] === "--installed") {
    cliInstalledOptIn = true;
    args = args.slice(1);
  }
  const command = args[0] ?? "help";

  // After --, everything is text or belongs to another program
  const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  const wantsHelp = flags.includes("--help") || flags.includes("-h");
  if (command === "help" || wantsHelp) {
    console.log(helpText(command === "help" ? args[1] : command));
    return;
  }

  if (command === "version" || command === "--version" || command === "-v") {
    console.log(`b4work ${B4WORK_VERSION}`);
    return;
  }

  if (Object.hasOwn(APP_FLAGS, command)) {
    await runAppCommand(command as keyof typeof APP_FLAGS, args);
    return;
  }

  if (command === "update") {
    const parsed = parseFlagsAndPositionals(
      args,
      "update",
      new Set(["--db"]),
      new Set(["--check", "--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for update: ${parsed.positionals.join(" ")}`);
    }
    const checkOnly = parsed.bools.has("--check");
    const json = parsed.bools.has("--json");
    if (!checkOnly && !RELEASE_DIR) {
      const msg =
        "This is the source code. Update it with git pull and pnpm install:app, or check for releases with: b4work update --check";
      if (json) {
        cliIo.json({
          status: "blocked",
          reason: "source_checkout",
          currentVersion: B4WORK_VERSION,
          error: msg,
        });
        process.exit(1);
      }
      throw new CliExitError(1, msg);
    }
    const conn = buildCliConnArgs(parsed.flags);
    const cancel = new AbortController();
    const onAbort = () => cancel.abort(new Error("Cancelled."));
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
      process.on(sig, onAbort);
    }
    try {
      const code = await runUpdateCommand({
        dbPath: conn.dbPath,
        checkOnly,
        json,
        signal: cancel.signal,
      });
      if (code !== 0) process.exit(code);
    } finally {
      for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        process.off(sig, onAbort);
      }
    }
    return;
  }

  if (command === "serve") {
    const parsed = parseFlagsAndPositionals(
      args,
      "serve",
      new Set(["--db", "--port", "--host"]),
      new Set(),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for serve: ${parsed.positionals.join(" ")}`);
    }
    const { dbPath } = buildCliConnArgs(parsed.flags);
    const cliPort = readPortFlag(parsed.flags);
    const effectivePort =
      cliPort ??
      parseDaemonPortOrExit(process.env.B4WORK_PORT, "B4WORK_PORT") ??
      readPort(dirname(dbPath));
    const effectiveHost =
      parsed.flags.get("--host")?.trim() || process.env.B4WORK_HOST?.trim() || undefined;
    assertNotInstalledFromCheckout({
      dbPath,
      port: effectivePort,
      host: effectiveHost,
      installed: cliInstalledOptIn,
    });
    const running = await findOwnDaemon(dbPath);
    if (running) throw new CliExitError(1, `B4Work is already running at ${running.url}`);

    if (cliInstalledOptIn) process.env.B4WORK_ALLOW_INSTALLED = "1";
    process.env.B4WORK_DB_PATH = dbPath;
    process.env.B4WORK_PORT = String(effectivePort);
    if (effectiveHost) process.env.B4WORK_HOST = effectiveHost;
    await import("./index.ts");
    return;
  }

  if (command === "connect" || command === "disconnect") {
    const parsed = parseFlagsAndPositionals(
      args,
      command,
      new Set(["--db"]),
      new Set(["--json", "--replace"]),
    );
    const [name, ...rest] = parsed.positionals;
    if (rest.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for ${command}: ${rest.join(" ")}`);
    }
    const { dbPath } = buildCliConnArgs(parsed.flags);
    const { agentConnections, agentServerFor } = await import("./agentConnections.ts");
    const { runConnectCommand } = await import("./cli-connect.ts");
    return runConnectCommand(agentConnections(agentServerFor(dbPath)), {
      name,
      disconnect: command === "disconnect",
      replace: parsed.bools.has("--replace"),
      json: parsed.bools.has("--json"),
    });
  }

  if (command === "mcp") {
    const parsed = parseFlagsAndPositionals(args, "mcp", new Set(["--db"]), new Set());
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for mcp: ${parsed.positionals.join(" ")}`);
    }
    const { dbPath } = buildCliConnArgs(parsed.flags);
    if (cliInstalledOptIn) process.env.B4WORK_ALLOW_INSTALLED = "1";
    process.env.B4WORK_DB_PATH = dbPath;
    await import("./mcp-entry.ts");
    return;
  }

  if (command === "today") {
    const parsed = parseFlagsAndPositionals(
      args,
      "today",
      new Set(["--db", "--port", "--host", "--date"]),
      new Set(["--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for today: ${parsed.positionals.join(" ")}`);
    }
    const code = await runTodayCommand({
      dateKey: parsed.flags.get("--date"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "add") {
    const parsed = parseFlagsAndPositionals(
      args,
      "add",
      new Set(["--db", "--port", "--host", "--space", "--project", "--priority"]),
      new Set(["--today", "--json"]),
    );
    const code = await runAddCommand({
      rawText: parsed.positionals.join(" "),
      spaceFlag: parsed.flags.get("--space"),
      projectFlag: parsed.flags.get("--project"),
      todayFlag: parsed.bools.has("--today"),
      priorityFlag: parsed.flags.get("--priority"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "list") {
    const parsed = parseFlagsAndPositionals(
      args,
      "list",
      new Set([
        "--db",
        "--port",
        "--host",
        "--space",
        "--project",
        "--status",
        "--priority",
        "--waiting",
        "--limit",
      ]),
      new Set(["--done", "--all", "--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(
        1,
        "Usage: b4work list [--space <name|none>] [--project <name|id|none>] [--status <status>] [--priority <level>] [--waiting <who>] [--done] [--all] [--limit <n>] [--json]",
      );
    }
    const rawLimit = parsed.flags.get("--limit");
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200) {
        throw new CliExitError(1, `Invalid --limit "${rawLimit}". Expected an integer 1..200.`);
      }
      limit = Number(rawLimit);
    }
    const code = await runListCommand({
      space: parsed.flags.get("--space"),
      project: parsed.flags.get("--project"),
      status: parsed.flags.get("--status"),
      priority: parsed.flags.get("--priority"),
      waitingOn: parsed.flags.get("--waiting"),
      done: parsed.bools.has("--done"),
      all: parsed.bools.has("--all"),
      limit,
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "edit") {
    const parsed = parseFlagsAndPositionals(
      args,
      "edit",
      new Set([
        "--db",
        "--port",
        "--host",
        "--title",
        "--space",
        "--project",
        "--status",
        "--priority",
        "--scheduled",
        "--due",
      ]),
      new Set([
        "--clear-project",
        "--clear-parent",
        "--promote-subtasks",
        "--today",
        "--clear-scheduled",
        "--clear-due",
        "--json",
      ]),
    );
    if (parsed.positionals.length !== 1) {
      throw new CliExitError(
        1,
        'Usage: b4work edit <id> [--title "<text>"] [--space <name|none>] [--project <name|id|none> | --clear-project] [--clear-parent] [--promote-subtasks] [--status <status>] [--priority <level>] [--today | --scheduled YYYY-MM-DD | --clear-scheduled] [--due YYYY-MM-DD | --clear-due] [--json]',
      );
    }
    const code = await runEditCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      title: parsed.flags.get("--title"),
      space: parsed.flags.get("--space"),
      project: parsed.flags.get("--project"),
      clearProject: parsed.bools.has("--clear-project"),
      clearParent: parsed.bools.has("--clear-parent"),
      promoteSubtasks: parsed.bools.has("--promote-subtasks"),
      status: parsed.flags.get("--status"),
      priority: parsed.flags.get("--priority"),
      today: parsed.bools.has("--today"),
      scheduledFor: parsed.flags.get("--scheduled"),
      clearScheduled: parsed.bools.has("--clear-scheduled"),
      dueOn: parsed.flags.get("--due"),
      clearDue: parsed.bools.has("--clear-due"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "search") {
    const parsed = parseFlagsAndPositionals(
      args,
      "search",
      new Set([
        "--db",
        "--port",
        "--host",
        "--limit",
        "--space",
        "--type",
        "--priority",
        "--waiting",
      ]),
      new Set(["--open", "--done", "--json"]),
    );
    if (parsed.bools.has("--open") && parsed.bools.has("--done")) {
      throw new CliExitError(1, "Cannot combine --open and --done on `b4work search`.");
    }
    const rawLimit = parsed.flags.get("--limit");
    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CliExitError(1, `Invalid --limit "${rawLimit}". Expected an integer 1..100.`);
      }
      limit = Number(rawLimit);
    }
    const rawType = parsed.flags.get("--type");
    let entityType: "item" | "page" | "habit" | undefined;
    if (rawType !== undefined) {
      const lowerType = rawType.trim().toLowerCase();
      if (lowerType !== "item" && lowerType !== "page" && lowerType !== "habit") {
        throw new CliExitError(1, `Invalid --type "${rawType}". Expected: item, page, or habit.`);
      }
      entityType = lowerType;
    }
    const code = await runSearchCommand({
      query: parsed.positionals.join(" "),
      spaceFlag: parsed.flags.get("--space"),
      entityType,
      open: parsed.bools.has("--open"),
      done: parsed.bools.has("--done"),
      priority: parsed.flags.get("--priority"),
      waitingOn: parsed.flags.get("--waiting"),
      limit,
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "space") {
    const parsed = parseFlagsAndPositionals(
      args,
      "space",
      new Set(["--db", "--port", "--host", "--target-date"]),
      new Set(["--archive", "--unarchive", "--json", "--clear-target-date"]),
    );
    const [space, another] = parsed.positionals;
    if (!space || another) {
      throw new CliExitError(1, "Write one name of a Space, as in: b4work space home");
    }
    const targetDate = parsed.flags.get("--target-date");
    const clearTargetDate = parsed.bools.has("--clear-target-date");
    if (targetDate !== undefined && clearTargetDate) {
      throw new CliExitError(1, "Use either --target-date or --clear-target-date, not both.");
    }
    const code = await runSpaceCommand({
      space,
      ...(targetDate !== undefined ? { targetDate } : {}),
      ...(clearTargetDate ? { clearTargetDate: true } : {}),
      archive: parsed.bools.has("--archive"),
      unarchive: parsed.bools.has("--unarchive"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "projects") {
    const parsed = parseFlagsAndPositionals(
      args,
      "projects",
      new Set(["--db", "--port", "--host", "--space", "--sort"]),
      new Set(["--all", "--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(
        1,
        "Usage: b4work projects [--space <name>] [--sort target|activity|name] [--all] [--json]",
      );
    }
    const rawSort = parsed.flags.get("--sort");
    if (
      rawSort !== undefined &&
      rawSort !== "target" &&
      rawSort !== "activity" &&
      rawSort !== "name"
    ) {
      throw new CliExitError(1, `Invalid --sort "${rawSort}". Use target, activity, or name.`);
    }
    const code = await runProjectsCommand({
      space: parsed.flags.get("--space"),
      sort: rawSort as ProjectsSortBy | undefined,
      includeAll: parsed.bools.has("--all"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "project") {
    const parsed = parseFlagsAndPositionals(
      args,
      "project",
      new Set([
        "--db",
        "--port",
        "--host",
        "--space",
        "--name",
        "--kind",
        "--status",
        "--target-date",
        "--description",
        "--color",
      ]),
      new Set(["--list", "--promote", "--demote", "--clear-target-date", "--unarchive", "--json"]),
    );
    const [subcommand, ...rest] = parsed.positionals;
    if (
      (subcommand !== "add" &&
        subcommand !== "edit" &&
        subcommand !== "archive" &&
        subcommand !== "unarchive" &&
        subcommand !== "delete") ||
      rest.length === 0
    ) {
      throw new CliExitError(
        1,
        'Usage: b4work project add "<name>" --space <space> [--list | --kind list|project] [--status <status>] [--target-date YYYY-MM-DD] [--description "<text>"] [--color <#hex>]\n       b4work project edit <list-or-project> [--space <space>] [--name "<name>"] [--promote | --demote | --kind list|project] [--status <status>] [--target-date YYYY-MM-DD | --clear-target-date] [--description "<text>"] [--color <#hex>]\n       b4work project archive <list-or-project> [--space <space>] [--unarchive]\n       b4work project delete <list-or-project> [--space <space>]',
      );
    }
    const code = await runProjectCommand({
      action: subcommand,
      target: rest.join(" "),
      space: parsed.flags.get("--space"),
      name: parsed.flags.get("--name"),
      kind: parsed.flags.get("--kind"),
      asList: parsed.bools.has("--list"),
      promote: parsed.bools.has("--promote"),
      demote: parsed.bools.has("--demote"),
      description: parsed.flags.get("--description"),
      status: parsed.flags.get("--status"),
      targetDate: parsed.flags.get("--target-date"),
      clearTargetDate: parsed.bools.has("--clear-target-date"),
      color: parsed.flags.get("--color"),
      unarchive: parsed.bools.has("--unarchive"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "handoff") {
    const parsed = parseFlagsAndPositionals(
      args,
      "handoff",
      new Set(["--db", "--port", "--host", "--ref"]),
      new Set(["--in-progress", "--prompt", "--json"]),
    );
    if (parsed.positionals.length < 2) {
      throw new CliExitError(
        1,
        'Usage: b4work handoff <id> "<instructions>" [--ref "..."] [--in-progress] [--prompt] [--json]',
      );
    }
    const code = await runHandoffCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      instructions: parsed.positionals.slice(1).join(" "),
      agentRef: parsed.flags.get("--ref"),
      moveToInProgress: parsed.bools.has("--in-progress"),
      prompt: parsed.bools.has("--prompt"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "inbox") {
    const parsed = parseFlagsAndPositionals(
      args,
      "inbox",
      new Set(["--db", "--port", "--host"]),
      new Set(["--later", "--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for inbox: ${parsed.positionals.join(" ")}`);
    }
    const code = await runInboxCommand({
      later: parsed.bools.has("--later"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "done") {
    const parsed = parseFlagsAndPositionals(
      args,
      "done",
      new Set(["--db", "--port", "--host"]),
      new Set(["--reopen", "--json"]),
    );
    if (parsed.positionals.length !== 1) {
      throw new CliExitError(1, "Usage: b4work done <id> [--reopen] [--json]");
    }
    const code = await runDoneCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      reopen: parsed.bools.has("--reopen"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "show") {
    const parsed = parseFlagsAndPositionals(
      args,
      "show",
      new Set(["--db", "--port", "--host"]),
      new Set(["--json"]),
    );
    if (parsed.positionals.length !== 1) {
      throw new CliExitError(1, "Usage: b4work show <id> [--json]");
    }
    const code = await runShowCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "prompt") {
    const parsed = parseFlagsAndPositionals(
      args,
      "prompt",
      new Set(["--db", "--port", "--host"]),
      new Set(["--raw", "--json"]),
    );
    if (parsed.bools.has("--raw") && parsed.bools.has("--json")) {
      throw new CliExitError(1, "Cannot combine --raw and --json on `b4work prompt`.");
    }
    if (parsed.positionals.length !== 1) {
      throw new CliExitError(1, "Usage: b4work prompt <id> [--raw] [--json]");
    }
    const code = await runPromptCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      raw: parsed.bools.has("--raw"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "reply") {
    const parsed = parseFlagsAndPositionals(
      args,
      "reply",
      new Set(["--db", "--port", "--host", "--note"]),
      new Set(["--keep", "--to-agent", "--done", "--json"]),
    );
    const modeCount = [
      parsed.bools.has("--keep"),
      parsed.bools.has("--to-agent"),
      parsed.bools.has("--done"),
    ].filter(Boolean).length;
    if (modeCount > 1) {
      throw new CliExitError(1, "Cannot combine --keep, --done, and --to-agent on `b4work reply`.");
    }
    if (parsed.flags.has("--note") && (parsed.bools.has("--keep") || parsed.bools.has("--done"))) {
      throw new CliExitError(
        1,
        "--note cannot be used with `--keep` or `--done` on `b4work reply`.",
      );
    }
    if (parsed.positionals.length < 2) {
      throw new CliExitError(
        1,
        'Usage: b4work reply <id> "<answer>" [--keep|--done] [--note "..."] [--json]',
      );
    }
    const handback = parsed.bools.has("--keep")
      ? "clear"
      : parsed.bools.has("--done")
        ? "complete"
        : parsed.bools.has("--to-agent")
          ? "agent"
          : undefined;
    const code = await runReplyCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      body: parsed.positionals.slice(1).join(" "),
      handback,
      waitingNote: parsed.flags.get("--note"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "wait") {
    const parsed = parseFlagsAndPositionals(
      args,
      "wait",
      new Set(["--db", "--port", "--host", "--timeout"]),
      new Set(["--json"]),
    );
    if (parsed.positionals.length !== 1) {
      throw new CliExitError(1, "Usage: b4work wait <id> [--timeout <seconds|duration>] [--json]");
    }
    const code = await runWaitCommand({
      idOrPrefix: parsed.positionals[0] ?? "",
      timeout: parsed.flags.get("--timeout"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "habits") {
    const parsed = parseFlagsAndPositionals(
      args,
      "habits",
      new Set(["--db", "--port", "--host", "--date", "--note", "--space", "--amount"]),
      new Set(["--uncheck", "--archived", "--json"]),
    );
    const rawSub = parsed.positionals[0] ?? "list";
    if (rawSub !== "list" && rawSub !== "log") {
      throw new CliExitError(1, `Unknown habits subcommand "${rawSub}". Expected: list or log.`);
    }
    if (rawSub === "list") {
      if (parsed.positionals.length > 1) {
        throw new CliExitError(
          1,
          `Unexpected arguments for habits list: ${parsed.positionals.slice(1).join(" ")}`,
        );
      }
      if (
        parsed.bools.has("--uncheck") ||
        parsed.flags.has("--note") ||
        parsed.flags.has("--amount")
      ) {
        throw new CliExitError(
          1,
          '--uncheck, --amount, and --note are only valid with "b4work habits log".',
        );
      }
    } else {
      if (parsed.positionals.length !== 2 || !(parsed.positionals[1] ?? "").trim()) {
        throw new CliExitError(
          1,
          'Usage: b4work habits log <name or ID> [--amount N] [--uncheck] [--date YYYY-MM-DD] [--note "..."] [--space <name>] [--json]',
        );
      }
      if (parsed.bools.has("--archived")) {
        throw new CliExitError(1, '--archived is only valid with "b4work habits list".');
      }
    }
    const rawAmount = parsed.flags.get("--amount");
    let amount: number | undefined;
    if (rawAmount !== undefined) {
      const parsedAmount = Number(rawAmount);
      if (!rawAmount.trim() || !Number.isFinite(parsedAmount) || parsedAmount < 0) {
        throw new CliExitError(
          1,
          `Invalid --amount "${rawAmount}". Expected a non-negative number.`,
        );
      }
      amount = parsedAmount;
    }
    const code = await runHabitsCommand({
      subcommand: rawSub,
      habit: parsed.positionals[1],
      uncheck: parsed.bools.has("--uncheck"),
      amount,
      dateKey: parsed.flags.get("--date"),
      note: parsed.flags.get("--note"),
      spaceFlag: parsed.flags.get("--space"),
      archived: parsed.bools.has("--archived"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "focus") {
    const parsed = parseFlagsAndPositionals(
      args,
      "focus",
      new Set(["--db", "--port", "--host", "--item", "--label", "--date", "--minutes", "--note"]),
      new Set(["--json", "--open"]),
    );
    const rawSub = parsed.positionals[0] ?? "status";
    if (
      rawSub !== "status" &&
      rawSub !== "start" &&
      rawSub !== "pause" &&
      rawSub !== "resume" &&
      rawSub !== "extend" &&
      rawSub !== "complete" &&
      rawSub !== "cancel"
    ) {
      throw new CliExitError(
        1,
        `Unknown focus subcommand "${rawSub}". Expected: status, start, pause, resume, extend, complete, or cancel.`,
      );
    }
    const openEnded = parsed.bools.has("--open");
    if (openEnded && rawSub !== "start") {
      throw new CliExitError(1, `--open is only valid with "b4work focus start".`);
    }
    if ((parsed.flags.has("--minutes") || parsed.flags.has("--note")) && rawSub !== "complete") {
      throw new CliExitError(
        1,
        `--minutes and --note are only valid with "b4work focus complete".`,
      );
    }
    let minutes: number | undefined;
    if (rawSub === "start") {
      if (parsed.positionals.length > 2) {
        throw new CliExitError(
          1,
          'Usage: b4work focus start [minutes=25 | --open] [--item <id>] [--label "..."] [--json]',
        );
      }
      if (parsed.positionals[1] !== undefined) {
        if (openEnded) {
          throw new CliExitError(1, "Choose either a number of minutes or --open, not both.");
        }
        if (!/^\d+$/.test(parsed.positionals[1])) {
          throw new CliExitError(
            1,
            `Invalid focus minutes "${parsed.positionals[1]}". Expected an integer 1..240.`,
          );
        }
        minutes = Number(parsed.positionals[1]);
      }
    } else if (rawSub === "extend") {
      if (parsed.positionals.length > 2) {
        throw new CliExitError(1, "Usage: b4work focus extend [minutes=10] [--json]");
      }
      if (parsed.flags.has("--item") || parsed.flags.has("--label")) {
        throw new CliExitError(1, `--item and --label are only valid with "b4work focus start".`);
      }
      if (parsed.positionals[1] !== undefined) {
        if (!/^\d+$/.test(parsed.positionals[1])) {
          throw new CliExitError(
            1,
            `Invalid extend minutes "${parsed.positionals[1]}". Expected an integer 1..120.`,
          );
        }
        minutes = Number(parsed.positionals[1]);
      }
    } else if (rawSub === "complete") {
      if (parsed.positionals.length > 1) {
        throw new CliExitError(
          1,
          `Unexpected arguments for focus complete: ${parsed.positionals.slice(1).join(" ")}`,
        );
      }
      if (parsed.flags.has("--item") || parsed.flags.has("--label")) {
        throw new CliExitError(1, `--item and --label are only valid with "b4work focus start".`);
      }
      const rawCompleteMins = parsed.flags.get("--minutes");
      if (rawCompleteMins !== undefined) {
        if (!/^\d+$/.test(rawCompleteMins)) {
          throw new CliExitError(
            1,
            `Invalid focus minutes "${rawCompleteMins}". Expected an integer 1..240.`,
          );
        }
        minutes = Number(rawCompleteMins);
      }
    } else {
      if (parsed.positionals.length > 1) {
        throw new CliExitError(
          1,
          `Unexpected arguments for focus ${rawSub}: ${parsed.positionals.slice(1).join(" ")}`,
        );
      }
      if (parsed.flags.has("--item") || parsed.flags.has("--label")) {
        throw new CliExitError(1, `--item and --label are only valid with "b4work focus start".`);
      }
    }
    const code = await runFocusCommand({
      subcommand: rawSub,
      minutes,
      openEnded,
      note: parsed.flags.get("--note"),
      itemIdOrPrefix: parsed.flags.get("--item"),
      label: parsed.flags.get("--label"),
      dateKey: parsed.flags.get("--date"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "trash") {
    const parsed = parseFlagsAndPositionals(
      args,
      "trash",
      new Set(["--db", "--port", "--host", "--type", "--q", "--limit"]),
      new Set(["--json"]),
    );
    const rawSub = parsed.positionals[0] ?? "list";
    if (rawSub !== "list" && rawSub !== "restore") {
      throw new CliExitError(1, `Unknown trash subcommand "${rawSub}". Expected: list or restore.`);
    }
    if (rawSub === "list") {
      if (parsed.positionals.length > 1) {
        throw new CliExitError(
          1,
          'Usage: b4work trash [list] [--type item|page|space|habit|cycle] [--q "..."] [--limit N] [--json]',
        );
      }
      const rawType = parsed.flags.get("--type");
      let entityType: ReturnType<typeof TrashEntityTypeSchema.parse> | undefined;
      if (rawType !== undefined) {
        const chk = TrashEntityTypeSchema.safeParse(rawType);
        if (!chk.success) {
          throw new CliExitError(
            1,
            `Invalid --type "${rawType}". Expected: item, page, space, habit, or cycle.`,
          );
        }
        entityType = chk.data;
      }
      const rawLimit = parsed.flags.get("--limit");
      let limit: number | undefined;
      if (rawLimit !== undefined) {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 200) {
          throw new CliExitError(1, `Invalid --limit "${rawLimit}". Expected integer 1..200.`);
        }
        limit = Number(rawLimit);
      }
      const code = await runTrashCommand({
        subcommand: "list",
        entityType,
        query: parsed.flags.get("--q"),
        limit,
        json: parsed.bools.has("--json"),
        ...buildCliConnArgs(parsed.flags),
      });
      if (code !== 0) process.exit(code);
      return;
    }

    // restore <type> <id-or-prefix>
    if (parsed.flags.has("--type") || parsed.flags.has("--q") || parsed.flags.has("--limit")) {
      throw new CliExitError(
        1,
        '--type, --q, and --limit are only valid with "b4work trash list".',
      );
    }
    if (parsed.positionals.length !== 3) {
      throw new CliExitError(
        1,
        "Usage: b4work trash restore <item|page|space|habit|cycle> <id> [--json]",
      );
    }
    const rawType = parsed.positionals[1] ?? "";
    const chk = TrashEntityTypeSchema.safeParse(rawType);
    if (!chk.success) {
      throw new CliExitError(
        1,
        `Invalid entity type "${rawType}". Expected: item, page, space, habit, or cycle.`,
      );
    }
    const code = await runTrashCommand({
      subcommand: "restore",
      entityType: chk.data,
      idOrPrefix: parsed.positionals[2],
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "undo") {
    const parsed = parseFlagsAndPositionals(
      args,
      "undo",
      new Set(["--db", "--port", "--host", "--batch"]),
      new Set(["--redo", "--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for undo: ${parsed.positionals.join(" ")}`);
    }
    const code = await runUndoCommand({
      batchId: parsed.flags.get("--batch"),
      redo: parsed.bools.has("--redo"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "log" || command === "note") {
    const parsed = parseFlagsAndPositionals(
      args,
      command,
      new Set(["--db", "--port", "--host", "--date", "--space"]),
      new Set(["--json"]),
    );
    const code = await runLogCommand({
      text: parsed.positionals.join(" "),
      dateKey: parsed.flags.get("--date"),
      spaceFlag: parsed.flags.get("--space"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  // "proposals" is its old name
  if (command === "approvals" || command === "proposals") {
    const parsed = parseFlagsAndPositionals(
      args,
      "approvals",
      new Set(["--db", "--port", "--host", "--status", "--space", "--reason"]),
      new Set(["--confirm-tainted", "--json"]),
    );
    const rawSub = parsed.positionals[0] ?? "list";
    if (
      rawSub !== "list" &&
      rawSub !== "approve" &&
      rawSub !== "reject" &&
      rawSub !== "approve-safe"
    ) {
      throw new CliExitError(
        1,
        `"${rawSub}" is not a part of b4work approvals. There are: list, approve, reject and approve-safe.`,
      );
    }
    if ((rawSub === "list" || rawSub === "approve-safe") && parsed.positionals.length > 1) {
      throw new CliExitError(
        1,
        `Unexpected arguments for approvals ${rawSub}: ${parsed.positionals.slice(1).join(" ")}`,
      );
    }
    if ((rawSub === "approve" || rawSub === "reject") && parsed.positionals.length !== 2) {
      throw new CliExitError(
        1,
        `Usage: b4work approvals ${rawSub} <id>${rawSub === "approve" ? " [--confirm-tainted]" : ' [--reason "..."]'} [--json]`,
      );
    }
    if (rawSub !== "reject" && parsed.flags.has("--reason")) {
      throw new CliExitError(1, '--reason is only valid with "b4work approvals reject".');
    }
    if (rawSub !== "approve" && parsed.bools.has("--confirm-tainted")) {
      throw new CliExitError(1, '--confirm-tainted is only valid with "b4work approvals approve".');
    }
    if (rawSub !== "list" && parsed.flags.has("--status")) {
      throw new CliExitError(1, '--status is only valid with "b4work approvals list".');
    }
    const code = await runProposalsCommand({
      subcommand: rawSub,
      idOrPrefix: parsed.positionals[1],
      status: parsed.flags.get("--status") as Parameters<typeof runProposalsCommand>[0]["status"],
      spaceFlag: parsed.flags.get("--space"),
      reason: parsed.flags.get("--reason"),
      confirmTainted: parsed.bools.has("--confirm-tainted"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "cycles") {
    const parsed = parseFlagsAndPositionals(
      args,
      "cycles",
      new Set(["--db", "--port", "--host", "--space"]),
      new Set(["--all", "--json"]),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for cycles: ${parsed.positionals.join(" ")}`);
    }
    const code = await runCyclesCommand({
      spaceFlag: parsed.flags.get("--space"),
      all: parsed.bools.has("--all"),
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "doctor") {
    const parsed = parseFlagsAndPositionals(args, "doctor", new Set(["--db"]), new Set(["--json"]));
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for doctor: ${parsed.positionals.join(" ")}`);
    }
    const connArgs = buildCliConnArgs(parsed.flags);
    const code = runDoctorCommand({
      dbPath: connArgs.dbPath,
      json: parsed.bools.has("--json"),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "backup") {
    const parsed = parseFlagsAndPositionals(
      args,
      "backup",
      new Set(["--db", "--port", "--host", "--password-file"]),
      new Set(["--json", "--force", "--password-stdin"]),
    );
    const connArgs = buildCliConnArgs(parsed.flags);
    const dbPath = connArgs.dbPath;
    const jsonOut = parsed.bools.has("--json");
    const positionals = parsed.positionals;
    const passwordFile = parsed.flags.get("--password-file");
    const passwordStdin = parsed.bools.has("--password-stdin");

    const sub = positionals[0] ?? "create";
    if (sub !== "create" && sub !== "list" && sub !== "verify" && sub !== "restore") {
      throw new CliExitError(
        1,
        "Usage: b4work backup [create|list|verify <file>|restore <file>] [--db <path>]",
      );
    }
    if (sub !== "restore" && parsed.bools.has("--force")) {
      throw new CliExitError(1, "--force is only valid with `b4work backup restore`");
    }
    if (sub !== "restore" && sub !== "create") {
      if (parsed.flags.has("--port") || parsed.flags.has("--host")) {
        throw new CliExitError(
          1,
          "--port and --host are only valid with `b4work backup create` or `b4work backup restore`",
        );
      }
    }
    if (sub !== "verify" && sub !== "restore") {
      if (passwordFile !== undefined || passwordStdin) {
        throw new CliExitError(
          1,
          "--password-file and --password-stdin are only valid with `b4work backup verify` or `b4work backup restore`",
        );
      }
    }
    if ((sub === "create" || sub === "list") && positionals.length > 1) {
      throw new CliExitError(
        1,
        `Unexpected arguments for backup ${sub}: ${positionals.slice(1).join(" ")}`,
      );
    }
    if ((sub === "verify" || sub === "restore") && positionals.length !== 2) {
      throw new CliExitError(
        1,
        sub === "verify"
          ? "Usage: b4work backup verify <file-or-filename> [--password-file <file>] [--json] [--db <path>]"
          : "Usage: b4work backup restore <file-or-filename> [--password-file <file>] [--force] [--json] [--db <path>]",
      );
    }

    const explicitDbFlag = connArgs.explicitDbFlag;
    if (
      explicitDbFlag &&
      (sub === "list" || (sub === "verify" && positionals[1] && !existsSync(positionals[1]))) &&
      !existsSync(dbPath)
    ) {
      if (jsonOut) {
        console.log(
          JSON.stringify({ ok: false, dbPath, error: `Database not found: ${dbPath}` }, null, 2),
        );
        process.exit(1);
      }
      throw new CliExitError(1, `Database not found: ${dbPath}`);
    }

    const resolveBackupTarget = (raw: string): string => {
      if (existsSync(raw)) return resolve(raw);
      const backupsDir = getBackupsDir(dbPath);
      if (backupsDir && isValidBackupFilename(raw)) {
        return join(backupsDir, raw);
      }
      return resolve(raw);
    };

    if (sub === "list") {
      const backups = listBackups(dbPath);
      if (jsonOut) {
        cliIo.json({ dbPath, backups });
      } else if (backups.length === 0) {
        print("No backups found.");
      } else {
        for (const b of backups) {
          const note =
            b.invalidReason === "empty"
              ? "  [empty file, not a backup]"
              : b.invalidReason === "invalid"
                ? "  [invalid file, not a backup]"
                : b.encrypted
                  ? "  [encrypted]"
                  : "";
          print(
            `${b.filename}  ${formatByteSize(b.sizeBytes)}  ${formatLocalMoment(b.createdAt)}${note}`,
          );
        }
      }
      return;
    }

    if (sub === "verify") {
      const rawTarget = positionals[1] ?? "";
      const targetPath = resolveBackupTarget(rawTarget);
      let password: string | undefined;
      if (passwordFile !== undefined || passwordStdin) {
        password = await readBackupPasswordForCli({ passwordFile, passwordStdin });
      }
      let report = verifySqliteBackup(targetPath, { password, dbPath });
      if (report.passwordRequired && password === undefined) {
        password = await readBackupPasswordForCli({});
        report = verifySqliteBackup(targetPath, { password, dbPath });
      }
      if (jsonOut) {
        cliIo.json(report);
      } else if (report.ok) {
        const label = report.encrypted ? "Encrypted backup valid" : "Backup valid";
        print(
          `[OK] ${label}: ${report.filePath} (${report.counts.spaces} spaces, ${report.counts.items} items, ${report.counts.pages} pages, ${report.counts.events} events)`,
        );
      } else {
        printErr(`[FAIL] Backup invalid: ${report.errors.join("; ")}`);
      }
      if (!report.ok) process.exit(1);
      return;
    }

    if (sub === "restore") {
      const rawTarget = positionals[1] ?? "";
      const force = parsed.bools.has("--force");
      if (!force) {
        // 1. Check live DB PID lockfile written by the daemon beside `<dbPath>.pid` (covers non-default ports & --db!)
        const pidFilePath = `${dbPath}.pid`;
        if (existsSync(pidFilePath)) {
          try {
            const info = JSON.parse(readFileSync(pidFilePath, "utf8")) as {
              pid?: number;
              host?: string;
              port?: number;
            };
            if (typeof info.pid === "number" && info.pid > 0) {
              let alive = false;
              try {
                process.kill(info.pid, 0);
                alive = true;
              } catch (err) {
                const code = (err as NodeJS.ErrnoException).code;
                if (code === "EPERM") alive = true;
              }
              if (alive) {
                const endpoint =
                  info.host && info.port
                    ? ` at http://${formatHttpHost(info.host)}:${info.port}`
                    : "";
                printErr(
                  `B4Work daemon (PID ${info.pid}) is running against ${dbPath}${endpoint}. Restore the backup in the app, under Settings > Backups. Or stop the daemon first, or pass --force.`,
                );
                process.exit(1);
              }
            }
          } catch {
            // Corrupt/stale PID file — continue to HTTP probe below
          }
        }

        // 2. Probe the configured HTTP daemon endpoint (or the default port only for the usual
        // installed DB); treat ANY HTTP response (including 401/403) as live so we never swap a
        // running DB, without probing port 4310 for non-default databases.
        const cliPort = readPortFlag(parsed.flags);
        const cliHost = parsed.flags.get("--host")?.trim();
        const hasCliEndpoint = Boolean(cliHost || cliPort !== undefined);
        const ignoreAmbientHttpEnv = Boolean(parsed.flags.get("--db")?.trim()) && !hasCliEndpoint;
        const envUrl = ignoreAmbientHttpEnv
          ? undefined
          : process.env.B4WORK_URL?.trim() || undefined;
        const envHost = ignoreAmbientHttpEnv
          ? undefined
          : process.env.B4WORK_HOST?.trim() || undefined;
        const envPort =
          ignoreAmbientHttpEnv || cliPort !== undefined
            ? undefined
            : parseDaemonPortOrExit(process.env.B4WORK_PORT, "B4WORK_PORT");
        const hasExplicitEndpoint = Boolean(
          hasCliEndpoint || envUrl || envHost || envPort !== undefined,
        );
        const port = cliPort ?? envPort ?? DEFAULT_DAEMON_PORT;
        const host = cliHost ?? envHost ?? "127.0.0.1";
        const probeBase = hasExplicitEndpoint
          ? (hasCliEndpoint
              ? `http://${formatHttpHost(host)}:${port}`
              : envUrl || `http://${formatHttpHost(host)}:${port}`
            ).replace(/\/+$/, "")
          : isUsualDbPath(dbPath)
            ? `http://127.0.0.1:${readPort(dirname(dbPath))}`
            : null;
        let respondedStatus: number | null = null;
        if (probeBase) {
          try {
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), 700);
            let authHeaders: Record<string, string> = {};
            try {
              const tok = process.env.B4WORK_TOKEN?.trim();
              if (tok) {
                authHeaders = { authorization: `Bearer ${tok}` };
              } else {
                const tokenFile = join(dirname(dbPath), "daemon.token");
                if (existsSync(tokenFile)) {
                  authHeaders = {
                    authorization: `Bearer ${readFileSync(tokenFile, "utf8").trim()}`,
                  };
                }
              }
            } catch {
              // Probe even without a token — a 401 response still proves a daemon is listening!
            }
            const res = await fetch(`${probeBase}/api/health`, {
              headers: authHeaders,
              signal: controller.signal,
            });
            clearTimeout(t);
            respondedStatus = res.status;
          } catch {
            // Connection refused / offline — safe to restore!
          }
        }

        if (respondedStatus !== null && probeBase) {
          printErr(
            `A B4Work daemon is responding at ${probeBase} (HTTP ${respondedStatus}). Restore the backup in the app, under Settings > Backups. Or stop the daemon first, or pass --force if it uses another database.`,
          );
          process.exit(1);
        }
      }

      const targetBackupPath = resolveBackupTarget(rawTarget);
      let restorePassword: string | undefined;
      if (passwordFile !== undefined || passwordStdin) {
        restorePassword = await readBackupPasswordForCli({ passwordFile, passwordStdin });
      } else {
        const encHeader = inspectEncryptedHeaderSync(targetBackupPath);
        if (encHeader.isEncrypted && encHeader.valid) {
          const localKey = readBackupKeyFile(dbPath);
          if (!localKey || !keyIdsMatch(localKey.keyId, encHeader.header.keyId)) {
            restorePassword = await readBackupPasswordForCli({});
          }
        }
      }

      const result = await restoreSqliteBackup({
        backupPath: targetBackupPath,
        targetDbPath: dbPath,
        password: restorePassword,
      });
      if (jsonOut) {
        cliIo.json(result);
      } else {
        print(`Restored ${result.targetDbPath} from ${result.restoredFrom}`);
        if (result.preRestoreBackupPath) {
          print(`Pre-restore safety snapshot saved: ${result.preRestoreBackupPath}`);
        }
        print(
          `Verified: ${result.counts.spaces} spaces, ${result.counts.items} items, ${result.counts.pages} pages, ${result.counts.events} events`,
        );
        if (result.copiedFiles > 0) {
          print(`Files copied from the folder of the backup: ${result.copiedFiles}`);
        }
        if (result.failedFiles > 0) {
          print(`Files that could not be read there: ${result.failedFiles}`);
        }
        if (result.notBroughtAlong.length > 0) {
          const labels: Record<string, string> = {
            email: "Email",
            t3: "T3 Code",
            mirror: "the Markdown folder",
            backup_copies: "the folder for copies",
          };
          const names = result.notBroughtAlong.map((f) => labels[f] ?? f);
          const list =
            names.length === 1
              ? names[0]
              : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
          print(
            `Not brought along from the other computer: ${list}. Set them up again in Settings.`,
          );
        }
        print("Connect your agents here too (b4work connect).");
      }
      return;
    }

    if (sub !== "create") {
      printErr("Usage: b4work backup [create|list|verify <file>|restore <file>] [--db <path>]");
      process.exit(1);
    }

    const conn = await resolveCliConnection({
      ...connArgs,
      explicitDbFlag: connArgs.explicitDbFlag,
      directSqliteOnly: connArgs.directSqliteOnly,
      explicitHttpTarget: connArgs.explicitHttpTarget,
    });
    if (conn.mode === "http") {
      const { backup } = await httpJson<{ backup: BackupInfo }>(conn, "/api/backups", {
        method: "POST",
        body: "{}",
      });
      if (jsonOut) {
        cliIo.json({ backup });
      } else {
        print(`Backup created: ${backup.filename} (${formatByteSize(backup.sizeBytes)})`);
      }
      return;
    }

    if (!existsSync(conn.dbPath)) {
      if (jsonOut) {
        console.log(
          JSON.stringify(
            { ok: false, dbPath: conn.dbPath, error: `Database not found: ${conn.dbPath}` },
            null,
            2,
          ),
        );
        process.exit(1);
      }
      throw new CliExitError(1, `Database not found: ${conn.dbPath}`);
    }

    const core = new B4WorkCore(conn.dbPath);
    try {
      const backup = createSqliteBackup(core);
      if (jsonOut) {
        cliIo.json({ backup });
      } else {
        print(`Backup created: ${backup.filename} (${formatByteSize(backup.sizeBytes)})`);
      }
    } finally {
      core.close();
    }
    return;
  }

  if (command === "export") {
    const parsed = parseFlagsAndPositionals(
      args,
      "export",
      new Set(["--db", "--port", "--host", "--format", "--out"]),
      new Set(),
    );
    if (parsed.positionals.length > 0) {
      throw new CliExitError(1, `Unexpected arguments for export: ${parsed.positionals.join(" ")}`);
    }
    const connArgs = buildCliConnArgs(parsed.flags);
    const rawFormat = parsed.flags.get("--format") ?? "json";
    if (rawFormat !== "json" && rawFormat !== "markdown") {
      throw new CliExitError(1, `Invalid --format "${rawFormat}". Expected "json" or "markdown".`);
    }
    const format = rawFormat;
    const outPath = parsed.flags.get("--out");
    const conn = await resolveCliConnection({
      ...connArgs,
      explicitDbFlag: connArgs.explicitDbFlag,
      directSqliteOnly: connArgs.directSqliteOnly,
      explicitHttpTarget: connArgs.explicitHttpTarget,
    });
    let content: string;
    if (conn.mode === "http") {
      content = await httpText(conn, `/api/export?format=${format}`);
    } else {
      if (!existsSync(conn.dbPath)) {
        throw new CliExitError(1, `Database file not found: ${conn.dbPath}`);
      }
      const core = new B4WorkCore(conn.dbPath);
      try {
        content =
          format === "markdown"
            ? buildWorkspaceMarkdownExport(core)
            : JSON.stringify(buildWorkspaceJsonExport(core));
      } finally {
        core.close();
      }
    }
    if (outPath) {
      const absOut = writePrivateOutputFileAtomicSafe(outPath, content);
      print(`Exported ${format} workspace to ${absOut}`);
    } else {
      cliIo.raw(`${content}\n`);
    }
    return;
  }

  if (command === "import") {
    const parsed = parseFlagsAndPositionals(
      args,
      "import",
      new Set(["--db", "--port", "--host", "--format", "--space", "--create-space"]),
      new Set(["--dry-run", "--json"]),
    );
    const filePath = parsed.positionals[0];
    if (!filePath || parsed.positionals.length > 1) {
      printErr(
        "Usage: b4work import <file> [--format auto|linear_csv|todoist_csv|plane_csv|generic_csv|trello_json|b4work_json] [--space <name>] [--dry-run] [--json] [--db <path>]",
      );
      process.exit(1);
    }
    const absFile = resolve(filePath);
    if (!existsSync(absFile)) {
      printErr(`Import file not found: ${absFile}`);
      process.exit(1);
    }
    const content = readFileSync(absFile, "utf8");
    const formatRaw = parsed.flags.get("--format") ?? "auto";
    const parsedFormat = ImportFormatSchema.safeParse(formatRaw);
    if (!parsedFormat.success) {
      printErr(`Invalid --format: ${formatRaw}`);
      process.exit(1);
    }
    const spaceNeedle = parsed.flags.get("--space");
    const createSpaceName = parsed.flags.get("--create-space");
    if (spaceNeedle && createSpaceName) {
      throw new CliExitError(1, "Use either --space or --create-space, not both.");
    }
    if (createSpaceName && isB4WorkJsonImport(parsedFormat.data, content)) {
      throw new CliExitError(
        1,
        "--create-space is not supported for b4work_json imports (a B4Work export preserves its own Spaces, or pass --space <name> to merge into an existing Space).",
      );
    }
    const dryRun = parsed.bools.has("--dry-run");
    const jsonOut = parsed.bools.has("--json");

    const printImportPreview = (preview: WorkspaceImportPreview) => {
      if (jsonOut) {
        cliIo.json(preview);
      } else {
        const extras: string[] = [];
        if (preview.counts.fieldDefinitions) {
          extras.push(`Fields: +${preview.counts.fieldDefinitions}`);
        }
        if (preview.counts.cycles) extras.push(`Cycles: +${preview.counts.cycles}`);
        if (preview.counts.habitEntries) {
          extras.push(`Habit days: +${preview.counts.habitEntries}`);
        }
        if (preview.counts.focusSessions) {
          extras.push(`Focus: +${preview.counts.focusSessions}`);
        }
        if (preview.counts.comments) {
          extras.push(`Comments: +${preview.counts.comments}`);
        }
        const extraSuffix = extras.length > 0 ? `, ${extras.join(", ")}` : "";
        const skippedLabel = preview.skippedSummary
          ? preview.skippedSummary
          : String(preview.counts.skipped);
        print(`Dry run (${preview.detectedFormat}):`);
        print(
          `  Spaces: +${preview.counts.spacesToCreate}, Labels: +${preview.counts.labelsToCreate}, Items: +${preview.counts.items}, Subtasks: +${preview.counts.subtasks}, Pages: +${preview.counts.pages}, Habits: +${preview.counts.habits}${extraSuffix}, Skipped: ${skippedLabel}`,
        );
        for (const line of describeImportInFileLines(preview)) {
          print(`  ${line}`);
        }
        const dueTimeNote = describeImportDueTimeNote(preview.dueTimesNormalized);
        if (dueTimeNote) {
          print(`  ${dueTimeNote}`);
        }
        const undatedDoneNote = describeImportUndatedCompletedNote(preview.undatedCompletedCount);
        if (undatedDoneNote) {
          print(`  ${undatedDoneNote}`);
        }
        const routing = describeImportSpaceRouting(preview.spaceDestinations);
        for (const line of routing.existingLines) {
          print(`  ${line}`);
        }
        if (routing.newSummary) {
          const maxListed = 5;
          const listedNames = routing.newSpaces
            .slice(0, maxListed)
            .map((sp) => sp.name)
            .join(", ");
          const more =
            routing.newSpaces.length > maxListed
              ? ` (+${routing.newSpaces.length - maxListed} more)`
              : "";
          print(`  ${routing.newSummary}: ${listedNames}${more}`);
        }
        if (preview.fieldNames && preview.fieldNames.length > 0) {
          const maxListed = 8;
          const listed = preview.fieldNames.slice(0, maxListed).join(", ");
          const more =
            preview.fieldNames.length > maxListed
              ? ` (+${preview.fieldNames.length - maxListed} more)`
              : "";
          print(`  Custom fields to add: ${listed}${more}`);
        }
        for (const w of preview.warnings) printErr(`  WARN: ${w}`);
      }
      if (preview.truncated) {
        throw new CliExitError(1, "");
      }
    };

    const printImportCommit = (result: WorkspaceImportCommitResult) => {
      if (jsonOut) {
        cliIo.json(result);
      } else {
        const extras: string[] = [];
        if (result.created.fieldDefinitions) {
          extras.push(`+${result.created.fieldDefinitions} field(s)`);
        }
        if (result.created.cycles) extras.push(`+${result.created.cycles} cycle(s)`);
        if (result.created.habitEntries) {
          extras.push(`+${result.created.habitEntries} habit day(s)`);
        }
        if (result.created.focusSessions) {
          extras.push(`+${result.created.focusSessions} focus session(s)`);
        }
        if (result.created.comments) {
          extras.push(`+${result.created.comments} comment(s)`);
        }
        const extraSuffix = extras.length > 0 ? `, ${extras.join(", ")}` : "";
        print(
          `Imported (${result.detectedFormat}, batch ${result.batchId}): +${result.created.spaces} space(s), +${result.created.labels} label(s), +${result.created.items} item(s), +${result.created.subtasks} subtask(s), +${result.created.pages} page(s), +${result.created.habits} habit(s)${extraSuffix}`,
        );
        for (const w of result.warnings) printErr(`  WARN: ${w}`);
      }
      if (result.truncated) {
        throw new CliExitError(1, "");
      }
    };

    const resolveTargetSpaceId = (
      spaces: ReadonlyArray<{ id: string; slug: string; name: string }>,
    ): string | undefined => {
      if (!spaceNeedle) return undefined;
      const needle = spaceNeedle.trim().toLowerCase();
      const found = spaces.find(
        (s) => s.slug.toLowerCase() === needle || s.name.toLowerCase() === needle,
      );
      if (!found) {
        const available = spaces.map((s) => s.name).join(", ");
        throw new CliExitError(
          1,
          available
            ? `There is no Space called "${spaceNeedle}". Available Spaces: ${available}.`
            : `There is no Space called "${spaceNeedle}". There are no Spaces yet.`,
        );
      }
      return found.id;
    };

    const connArgs = buildCliConnArgs(parsed.flags);
    const conn = await resolveCliConnection({
      ...connArgs,
      explicitDbFlag: connArgs.explicitDbFlag,
      directSqliteOnly: connArgs.directSqliteOnly,
      explicitHttpTarget: connArgs.explicitHttpTarget,
    });
    try {
      if (conn.mode === "http") {
        const targetSpaceId = spaceNeedle
          ? resolveTargetSpaceId(
              (await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces")).spaces.map(
                (entry) => entry.space,
              ),
            )
          : undefined;
        const payload = {
          format: parsedFormat.data,
          content,
          ...(targetSpaceId !== undefined ? { targetSpaceId } : {}),
          ...(createSpaceName ? { createSpaceName } : {}),
        };
        if (dryRun) {
          const { preview } = await httpJson<{ preview: WorkspaceImportPreview }>(
            conn,
            "/api/import/preview",
            { method: "POST", body: JSON.stringify(payload) },
          );
          printImportPreview(preview);
        } else {
          const { result } = await httpJson<{ result: WorkspaceImportCommitResult }>(
            conn,
            "/api/import/commit",
            { method: "POST", body: JSON.stringify(payload) },
          );
          printImportCommit(result);
        }
      } else {
        const runImport = (core: B4WorkCore) => {
          const targetSpaceId = resolveTargetSpaceId(core.listSpaces());
          if (dryRun) {
            printImportPreview(
              previewWorkspaceImport(core, {
                format: parsedFormat.data,
                content,
                targetSpaceId,
                createSpaceName,
              }),
            );
          } else {
            printImportCommit(
              commitWorkspaceImport(core, {
                format: parsedFormat.data,
                content,
                targetSpaceId,
                createSpaceName,
              }),
            );
          }
        };
        if (dryRun) {
          withDryRunCore(conn.dbPath, connArgs.explicitDbFlag, runImport);
        } else {
          if (connArgs.explicitDbFlag && !existsSync(conn.dbPath)) {
            throw new CliExitError(1, `Database file not found: ${conn.dbPath}`);
          }
          const core = new B4WorkCore(conn.dbPath);
          try {
            runImport(core);
          } finally {
            core.close();
          }
        }
      }
    } catch (err) {
      if (err instanceof CliExitError) {
        if (err.message) printErr(err.message);
        process.exit(err.code);
      }
      if (isB4WorkError(err) || (err instanceof Error && "status" in err)) {
        printErr(`Import failed: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
    return;
  }

  if (command === "mirror") {
    const parsed = parseFlagsAndPositionals(
      args,
      "mirror",
      new Set(["--db", "--port", "--host"]),
      new Set(["--force", "--dry-run", "--json", "--import-new-pages"]),
    );
    const sub = parsed.positionals[0];
    const dir = parsed.positionals[1];
    if ((sub !== "export" && sub !== "import") || !dir || parsed.positionals.length > 2) {
      printErr(
        "Usage: b4work mirror <export|import> <dir> [--import-new-pages] [--force] [--dry-run] [--json] [--db <path>]",
      );
      process.exit(1);
    }
    const dryRun = parsed.bools.has("--dry-run");
    const jsonOut = parsed.bools.has("--json");
    const force = parsed.bools.has("--force");
    const importNewPages = parsed.bools.has("--import-new-pages");
    if (sub === "export" && force) {
      throw new CliExitError(1, "--force is only valid with `b4work mirror import`");
    }
    if (sub === "export" && importNewPages) {
      throw new CliExitError(1, "--import-new-pages is only valid with `b4work mirror import`");
    }

    const printMirrorExport = (res: VaultMirrorExportResult) => {
      const renamedCount = res.renamedFiles?.length ?? 0;
      const unknownPages = res.unknownPageFiles?.length ?? 0;
      const unknownItems = res.unknownItemFiles?.length ?? 0;
      const unknownTotal = unknownPages + unknownItems;
      if (jsonOut) {
        cliIo.json(res);
      } else if (dryRun) {
        const extras = [
          `would remove ${res.removedStaleFiles.length} deleted/archived file(s)`,
          renamedCount > 0 ? `would rename ${renamedCount} file(s)` : "",
          `would leave ${res.preservedDirtyFiles.length} changed file(s) alone`,
          unknownTotal > 0
            ? `would leave ${unknownTotal} file(s) from another B4Work alone (${unknownPages} page(s), ${unknownItems} item(s))`
            : "",
        ]
          .filter(Boolean)
          .join(", ");
        print(
          `Dry run export to ${res.targetDir}: would write ${res.pagesWritten} page(s), ${res.itemsWritten} item(s) and ${res.filesCopied} file(s) of theirs, ${extras}`,
        );
      } else {
        const extras = [
          `removed ${res.removedStaleFiles.length} deleted/archived file(s)`,
          renamedCount > 0 ? `renamed ${renamedCount} file(s)` : "",
          res.preservedDirtyFiles.length > 0
            ? `left ${res.preservedDirtyFiles.length} changed file(s) alone`
            : "",
          unknownTotal > 0
            ? `left ${unknownTotal} file(s) from another B4Work alone (${unknownPages} page(s), ${unknownItems} item(s))`
            : "",
        ]
          .filter(Boolean)
          .join(", ");
        print(
          `Mirrored ${res.pagesWritten} page(s), ${res.itemsWritten} item(s) and ${res.filesCopied} new file(s) of theirs to ${res.targetDir} (${extras})`,
        );
      }
    };

    const printMirrorImport = (res: VaultMirrorImportResult) => {
      const unknownPages = res.unknownPageFiles?.length ?? 0;
      const unknownItems = res.unknownItemFiles?.length ?? 0;
      const unknownTotal = unknownPages + unknownItems;
      const createdPart = [
        res.pagesCreated ? `, ${res.pagesCreated} new page(s)` : "",
        res.filesAdded ? `, ${res.filesAdded} new file(s)` : "",
      ].join("");
      const unknownPart =
        unknownTotal > 0
          ? `, ${unknownTotal} file(s) from another B4Work (${unknownPages} page(s), ${unknownItems} item(s))`
          : "";
      if (jsonOut) {
        cliIo.json(res);
      } else if (dryRun) {
        print(
          `Dry run import from ${res.sourceDir}: would update ${res.pagesUpdated} page(s) and ${res.itemsUpdated} item(s)${createdPart}, ${res.unchanged} unchanged, ${res.conflicts.length} conflict(s)${unknownPart}`,
        );
        for (const conflict of res.conflicts) {
          printErr(`  CONFLICT ${conflict.file}: ${conflict.reason}`);
        }
      } else {
        print(
          `Imported from ${res.sourceDir}: ${res.pagesUpdated} page(s) updated, ${res.itemsUpdated} item(s) updated${createdPart}, ${res.unchanged} unchanged, ${res.conflicts.length} conflict(s)${unknownPart}`,
        );
        for (const conflict of res.conflicts) {
          printErr(`  CONFLICT ${conflict.file}: ${conflict.reason}`);
        }
      }
    };

    const connArgs = buildCliConnArgs(parsed.flags);
    const conn = await resolveCliConnection({
      ...connArgs,
      explicitDbFlag: connArgs.explicitDbFlag,
      directSqliteOnly: connArgs.directSqliteOnly,
      explicitHttpTarget: connArgs.explicitHttpTarget,
    });
    if (conn.mode === "http") {
      // Resolve relative CLI paths against the caller's cwd so the daemon targets the exact folder.
      const httpDir = dir.startsWith("~") ? dir : resolve(dir);
      if (sub === "export") {
        const { result } = await httpJson<{ result: VaultMirrorExportResult }>(
          conn,
          "/api/mirror/export",
          { method: "POST", body: JSON.stringify({ dir: httpDir, dryRun }) },
        );
        printMirrorExport(result);
      } else {
        const { result } = await httpJson<{ result: VaultMirrorImportResult }>(
          conn,
          "/api/mirror/import",
          {
            method: "POST",
            body: JSON.stringify({ dir: httpDir, force, dryRun, importNewPages }),
          },
        );
        printMirrorImport(result);
      }
      return;
    }

    const runMirror = (core: B4WorkCore) => {
      if (sub === "export") {
        const res = exportVaultMirror(core, dir, {
          dryRun,
          allowRelative: true,
          dbPath: conn.dbPath,
        });
        if (!dryRun) {
          core.setVaultMirrorDir(res.targetDir);
        }
        printMirrorExport(res);
      } else {
        const res = importVaultMirror(core, dir, {
          force,
          dryRun,
          importNewPages,
          allowRelative: true,
          dbPath: conn.dbPath,
        });
        if (!dryRun) {
          core.setVaultMirrorDir(res.sourceDir);
        }
        printMirrorImport(res);
      }
    };
    if (dryRun) {
      withDryRunCore(conn.dbPath, connArgs.explicitDbFlag, runMirror);
    } else {
      if (connArgs.explicitDbFlag && !existsSync(conn.dbPath)) {
        throw new CliExitError(1, `Database file not found: ${conn.dbPath}`);
      }
      const core = new B4WorkCore(conn.dbPath);
      try {
        runMirror(core);
      } finally {
        core.close();
      }
    }
    return;
  }

  if (command === "email") {
    const parsed = parseFlagsAndPositionals(
      args,
      "email",
      new Set(["--db", "--port", "--host", ...EMAIL_VALUE_FLAGS]),
      new Set(["--json"]),
    );
    const code = await runEmailCommand({
      positionals: parsed.positionals,
      flags: parsed.flags,
      json: parsed.bools.has("--json"),
      ...buildCliConnArgs(parsed.flags),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === "calendar") {
    const parsed = parseFlagsAndPositionals(
      args,
      "calendar",
      new Set(["--db", "--port", "--host", "--space", "--out"]),
      new Set(["--include-completed", "--full", "--no-cycles", "--reminders"]),
    );
    if (parsed.positionals[0] !== "export" || parsed.positionals.length !== 1) {
      throw new CliExitError(
        1,
        "Usage: b4work calendar export [--space <name>] [--include-completed] [--full] [--no-cycles] [--reminders] [--out <path.ics>] [--db <path>]",
      );
    }
    const connArgs = buildCliConnArgs(parsed.flags);
    const code = await runCalendarExportCommand({
      ...connArgs,
      spaceFlag: parsed.flags.get("--space"),
      includeCompleted: parsed.bools.has("--include-completed"),
      full: parsed.bools.has("--full"),
      noCycles: parsed.bools.has("--no-cycles"),
      reminders: parsed.bools.has("--reminders"),
      outPath: parsed.flags.get("--out"),
    });
    if (code !== 0) process.exit(code);
    return;
  }

  printErr(`Unknown command: ${command}. For a list, run: b4work help`);
  process.exit(1);
}

main().catch((err) => {
  if (err instanceof CliExitError) {
    if (err.message) printErr(err.message);
    process.exit(err.code);
  }
  if (err instanceof InstalledTargetBlockedError) {
    printErr(`Error: ${err.message}`);
    process.exit(1);
  }
  const storage = classifyStorageError(err, { dbPath: lastCliDbPath, operation: "open" });
  if (storage) {
    printErr(storage.message);
    process.exit(1);
  }
  if (isB4WorkError(err)) {
    printErr(err.message);
    process.exit(1);
  }
  if (err instanceof Error) {
    if (process.env.B4WORK_DEBUG === "1") console.error(err);
    else printErr(`Error: ${err.message}`);
    process.exit(1);
  }
  printErr(`Error: ${String(err)}`);
  process.exit(1);
});
