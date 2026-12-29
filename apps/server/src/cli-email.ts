import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  DateKeySchema,
  type EmailCheckResult,
  type EmailSetupInput,
  type EmailStatus,
  type SpaceWithMeta,
} from "@b4work/contracts";
import { EMAIL_CLOCK_DIFFERENCE_MS } from "@b4work/core";
import {
  type CliConnectionArgs,
  type CliConnectionInfo,
  createTerminalIo,
  httpJson,
  resolveCliConnection,
  type TerminalIo,
} from "./cliApi.ts";
import {
  DEFAULT_AGENTS_PER_HOUR,
  type EmailAgent,
  hasEmailAgentLog,
  readEmailAgent,
  writeEmailAgent,
} from "./emailAgent.ts";
import { findProgram } from "./programs.ts";
import { isLoopbackHost } from "./security.ts";

const SETUP_FLAGS = [
  "--address",
  "--password-file",
  "--from",
  "--folder",
  "--space",
  "--since",
  "--imap-host",
  "--imap-port",
  "--auth-server",
];
const AGENT_FLAGS = ["--max-per-hour"];
export const EMAIL_VALUE_FLAGS: readonly string[] = [...SETUP_FLAGS, ...AGENT_FLAGS];
/** A flood of forged mail would push the settings off the screen. */
const MAX_LISTED = 20;

const GMAIL_HOST = "imap.gmail.com";
const GOOGLE_APP_PASSWORDS_URL = "https://myaccount.google.com/apppasswords";

const USAGE = `Usage:
  b4work email [status] [--json]
  b4work email setup --address <mailbox> --password-file <path> --from <a@example.com,b@example.com>
                      [--folder <name>] [--space <name|intake>] [--since YYYY-MM-DD]
                      [--imap-host <host>] [--imap-port <port>] [--auth-server <name>]
  b4work email check | on | off | remove
  b4work email agent [off]
  b4work email agent [--max-per-hour <n>] -- <program> [arguments, where {title} is the item's title]

A title can be anyone's words, so {title} must be an argument of its own, as in --title {title}, and
never part of a shell command or a script.
`;

export interface EmailCommandArgs extends CliConnectionArgs {
  positionals: readonly string[];
  flags: ReadonlyMap<string, string>;
  json?: boolean;
}

/** Everything about the optional mailbox: what it's connected to, and what it starts. */
export async function runEmailCommand(args: EmailCommandArgs): Promise<number> {
  const io = createTerminalIo(args.io);
  const [subcommand = "status", ...rest] = args.positionals;
  const allowedFlags =
    subcommand === "setup" ? SETUP_FLAGS : subcommand === "agent" ? AGENT_FLAGS : [];
  const strayFlag = EMAIL_VALUE_FLAGS.find(
    (flag) => args.flags.has(flag) && !allowedFlags.includes(flag),
  );
  const isKnown = ["status", "setup", "check", "on", "off", "remove", "agent"].includes(subcommand);
  if (!isKnown || strayFlag || (rest.length > 0 && subcommand !== "agent")) {
    if (strayFlag) io.stderr(`${strayFlag} doesn't go with "b4work email ${subcommand}".\n`);
    io.stderr(USAGE);
    return 1;
  }

  try {
    if (subcommand === "agent") return runAgentSubcommand(args, rest, io);

    const conn = await connect(args);
    let email: EmailStatus;
    let result: EmailCheckResult | undefined;
    if (subcommand === "remove") {
      const { email: before } = await httpJson<{ email: EmailStatus }>(conn, "/api/email");
      ({ email } = await httpJson<{ email: EmailStatus }>(conn, "/api/email", {
        method: "DELETE",
      }));
      if (args.json) {
        io.json({ email });
        return 0;
      }
      if (!before.settings.address && !before.hasPassword && !before.agent) {
        io.stdout("No mailbox is connected.\n");
        return 0;
      }
      const revokeHint =
        before.settings.host === GMAIL_HOST
          ? `Also delete the app password in your Google account: ${GOOGLE_APP_PASSWORDS_URL}`
          : `Also revoke the app password with your mail provider (${before.settings.host}).`;
      io.stdout(
        `Mailbox removed. Items that already came from email stay in B4Work.\n${revokeHint}\n`,
      );
      return 0;
    }
    if (subcommand === "status") {
      ({ email } = await httpJson<{ email: EmailStatus }>(conn, "/api/email"));
    } else if (subcommand !== "check") {
      const input =
        subcommand === "setup"
          ? await readSetupFlags(conn, args.flags)
          : { enabled: subcommand === "on" };
      ({ email } = await httpJson<{ email: EmailStatus }>(conn, "/api/email", {
        method: "PUT",
        body: JSON.stringify(input),
      }));
    } else {
      ({ email, result } = await checkNow(conn));
    }
    // Shows right away whether the login works
    if (subcommand === "setup") {
      ({ email, result } = await checkNow(conn).catch((err: Error) => {
        throw new Error(`Saved, but the first check failed. ${err.message}`);
      }));
    }

    if (args.json) {
      io.json({ result, email });
      return 0;
    }
    if (result) io.stdout(`${describeResult(result)}\n`);
    if (subcommand !== "check") io.stdout(await describeStatus(conn, email));
    return 0;
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const message =
      subcommand === "setup" && /^Add the mailbox's password first\.?$/.test(raw.trim())
        ? "Add the mailbox's password first. Put the password in a file, and pass it with --password-file <file>."
        : raw;
    io.stderr(`${message}\n`);
    return 1;
  }
}

/** The mailbox belongs to the running app, so `--db` picks the app that has that file open. */
async function connect(args: CliConnectionArgs): Promise<CliConnectionInfo> {
  const conn = await resolveCliConnection({
    ...args,
    explicitDbFlag: false,
    directSqliteOnly: false,
    explicitHttpTarget: Boolean(args.explicitHttpTarget),
  });
  if (conn.mode !== "http") {
    throw new Error("B4Work checks email while it's running. Start it first.");
  }
  return conn;
}

function checkNow(conn: CliConnectionInfo) {
  return httpJson<{ result: EmailCheckResult; email: EmailStatus }>(conn, "/api/email/check", {
    method: "POST",
    body: "{}",
  });
}

async function readSetupFlags(
  conn: CliConnectionInfo,
  flags: ReadonlyMap<string, string>,
): Promise<EmailSetupInput> {
  const port = flags.get("--imap-port");
  const since = flags.get("--since");
  const passwordFile = flags.get("--password-file");
  const space = flags.get("--space");
  return {
    enabled: true,
    address: flags.get("--address"),
    host: flags.get("--imap-host"),
    port: port === undefined ? undefined : Number(port),
    authServer: flags.get("--auth-server"),
    approvedSenders: flags
      .get("--from")
      ?.split(",")
      .map((address) => address.trim())
      .filter(Boolean),
    doneFolder: flags.get("--folder"),
    spaceId: space === undefined ? undefined : await findSpaceId(conn, space),
    since: since === undefined ? undefined : startOfDay(since),
    password: passwordFile === undefined ? undefined : readFileSync(resolve(passwordFile), "utf8"),
  };
}

async function findSpaceId(conn: CliConnectionInfo, name: string): Promise<string | null> {
  const wanted = name.trim().toLowerCase();
  const { spaces } = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
  const found = spaces.find(
    ({ space }) => space.slug.toLowerCase() === wanted || space.name.toLowerCase() === wanted,
  );
  if (found) return found.space.id;
  if (wanted === "intake") return null;
  const names = spaces.map(({ space }) => space.name).join(", ");
  throw new Error(
    names
      ? `There is no Space called "${name}". Available Spaces: ${names} (or "intake").`
      : `There is no Space called "${name}". There are no Spaces yet (or use "intake").`,
  );
}

function startOfDay(dateKey: string): string {
  if (!DateKeySchema.safeParse(dateKey).success) {
    throw new Error(`Invalid --since "${dateKey}". Expected a date (YYYY-MM-DD).`);
  }
  return new Date(`${dateKey}T00:00:00`).toISOString();
}

function describeResult(result: EmailCheckResult): string {
  const parts = [
    `${result.created} new`,
    `${result.updated} updated`,
    `${result.filed} filed`,
    ...(result.agentsStarted > 0 ? [`${result.agentsStarted} started with an agent`] : []),
  ];
  return `Checked the mailbox: ${parts.join(", ")}.`;
}

async function describeStatus(conn: CliConnectionInfo, email: EmailStatus): Promise<string> {
  const { settings } = email;
  if (!settings.address) {
    return `Email: off. No mailbox is connected.\n\n${USAGE}`;
  }
  let spaceName = "Intake";
  if (settings.spaceId !== null) {
    const { spaces } = await httpJson<{ spaces: SpaceWithMeta[] }>(conn, "/api/spaces");
    spaceName = spaces.find(({ space }) => space.id === settings.spaceId)?.space.name ?? "Intake";
  }
  const lines = [
    `Email: ${settings.enabled ? "on" : "off"}`,
    `  Mailbox: ${settings.address} (${settings.host})`,
    `  Approved senders: ${settings.approvedSenders.join(", ") || "none"}`,
    `  New items go to: ${spaceName}`,
    `  Finished threads move to: ${settings.doneFolder}`,
    `  Mail counts from: ${settings.since ? formatTime(settings.since) : "when it's switched on"}`,
    `  Last check: ${email.lastCheckedAt ? formatTime(email.lastCheckedAt) : "none since B4Work started"}`,
    `  Agent: ${email.agent ? `${email.agent.program}, at most ${email.agent.maxPerHour} an hour` : "none"}`,
  ];
  if (!email.hasPassword) {
    lines.push("  Password: missing");
  } else if (!settings.enabled) {
    lines.push('  Password: still saved on this computer (use "b4work email remove" to delete it)');
  }
  if (email.lastError) lines.push(`  Problem: ${email.lastError}`);
  if (email.skipped.length > 0) {
    lines.push("  Left in the Inbox without an item:");
    for (const { from, subject, receivedAt, reason } of email.skipped.slice(0, MAX_LISTED)) {
      lines.push(`    - ${formatTime(receivedAt)}, ${from}, "${subject}". ${reason}`);
    }
    const rest = email.skipped.length - MAX_LISTED;
    if (rest > 0) lines.push(`    - and ${rest} older ones, which --json lists too`);
  }
  return `${lines.join("\n")}\n`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Works on the file beside the database, because the daemon never takes a command to run. */
function runAgentSubcommand(args: EmailCommandArgs, command: string[], io: TerminalIo): number {
  const daemonHost = args.envUrl ? new URL(args.envUrl).hostname : args.host;
  if (daemonHost && !isLoopbackHost(daemonHost)) {
    throw new Error(
      `Run this on ${daemonHost}, because agents start on the computer B4Work runs on.`,
    );
  }
  const dataDir = dirname(args.dbPath);
  const maxPerHour = args.flags.get("--max-per-hour");
  let agent: EmailAgent | null = null;
  let removedLog = false;
  if (command[0] === "off") {
    removedLog = hasEmailAgentLog(dataDir);
    writeEmailAgent(dataDir, null);
  } else if (command.length === 0 && maxPerHour === undefined) {
    agent = readEmailAgent(dataDir);
  } else {
    agent = readExistingAgent(dataDir);
    const [program, ...programArgs] = command;
    if (!program && !agent) throw new Error(`Add the command to run.\n${USAGE}`);
    if (process.platform === "win32" && command.some((arg) => arg.includes("{title}"))) {
      // There every program splits its arguments by itself, and some run what they find in them
      throw new Error("On Windows, the command can't contain {title}.");
    }
    if (canRunTitle(command)) {
      throw new Error(
        `This could run what an email's subject says. Pass {title} as an argument of its own, such as --title {title}, but not to ssh. With a shell: sh -c 'my-agent --title "$1"' sh {title}`,
      );
    }
    const limit = maxPerHour === undefined ? undefined : Number(maxPerHour);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      throw new Error(`Invalid --max-per-hour "${maxPerHour}". Expected 1 to 100.`);
    }
    const path = program && findProgram(program);
    if (path === null) throw new Error(`Program not found: ${program}`);
    agent = {
      command: path ? [path, ...programArgs] : (agent?.command ?? []),
      since: agent?.since ?? new Date(Date.now() - EMAIL_CLOCK_DIFFERENCE_MS).toISOString(),
      maxPerHour: limit ?? agent?.maxPerHour ?? DEFAULT_AGENTS_PER_HOUR,
    };
    writeEmailAgent(dataDir, agent);
  }

  if (args.json) {
    io.json({ agent });
  } else if (agent) {
    io.stdout(
      `New mail starts an agent, at most ${agent.maxPerHour} an hour, for mail from ${formatTime(agent.since)} on:\n  ${agent.command.map(quoteArgument).join(" ")}\n`,
    );
  } else if (removedLog) {
    io.stdout("New mail doesn't start an agent. Removed email-agent.log.\n");
  } else {
    io.stdout("New mail doesn't start an agent.\n");
  }
  return 0;
}

/** Programs that run the first argument that isn't an option, as code, a file or a program. */
const INTERPRETER =
  /(?:^|[/\\])(?:(?:ba|c|da|fi|k|tc|z)?sh|[gmn]?awk|bun|cmd|cscript|deno|env|node|osascript|perl|php|powershell|pwsh|python[\d.]*|ruby|wscript)(?:\.exe)?$/i;
/** Windows `cmd.exe` always evaluates command strings and batch arguments through the shell. */
const CMD_SHELL = /(?:^|[/\\])cmd(?:\.exe)?$/i;
const ENV_PROGRAM = /(?:^|[/\\])env(?:\.exe)?$/i;
const SCRIPT_HOST = /(?:^|[/\\])[cw]script(?:\.exe)?$/i;
const POWERSHELL = /(?:^|[/\\])(?:powershell|pwsh)(?:\.exe)?$/i;
const JS_RUNTIME_RUNNER = /(?:^|[/\\])(?:bun|deno)(?:\.exe)?$/i;
/** Options that take code, as in `bash -lc`, `perl -ne`, `node --eval` and `env -S`. */
const CODE_OPTION = /^(?:-[A-Za-z]{0,2}[ceES]|--(?:command|eval|exec|split-string))$/;
const SHELL_CODE_OPTION = /^(?:-(?:command|encodedcommand|enc)|\/[ck])$/i;
/** Options whose value could be taken for the script, as in `bash -c -o errexit` and `awk -F ,`. */
const VALUE_OPTION = /^[-+][A-Za-z]*[oOFrv]$/;
const POWERSHELL_VALUE_OPTION =
  /^-(?:executionpolicy|ep|windowstyle|w|inputformat|if|outputformat|of|configurationname|workingdirectory|wd|settingsfile)$/i;
const JS_RUNNER_SUBCOMMAND = /^(?:eval|exec|run|x)$/i;
/** Also in a shell's script. ssh joins its arguments to a command for the shell at the other end. */
const SSH = /(?:^|[\s/\\;&|(])(?:auto)?ssh(?:\.exe)?(?:\s|$)/i;

function isCodeOption(flag: string): boolean {
  return CODE_OPTION.test(flag) || SHELL_CODE_OPTION.test(flag);
}

/** Whether the command could run {title} instead of passing it to a fixed program or script. */
export function canRunTitle(command: readonly string[]): boolean {
  if (!command.some((arg) => arg.includes("{title}"))) return false;
  if (command.some((arg) => SSH.test(arg))) return true;
  let interpreter: string | null = null;
  let hasScript = false;
  for (const [i, arg] of command.entries()) {
    const previous = command[i - 1] ?? "";
    if (arg.includes("{title}")) {
      const match = /^(?:(--?[\w-]+)=)?\{title\}$/.exec(arg);
      if (!match || i === 0 || interpreter || isCodeOption(match[1] ?? previous)) return true;
    }
    if (!hasScript && CMD_SHELL.test(arg)) return true;
    // Whatever comes after the script is for the script
    if (hasScript || /^(?:[-+]|\w+=)/.test(arg) || VALUE_OPTION.test(previous)) continue;
    if (interpreter) {
      if (SCRIPT_HOST.test(interpreter) && arg.startsWith("//")) continue;
      if (POWERSHELL.test(interpreter) && POWERSHELL_VALUE_OPTION.test(previous)) continue;
      if (JS_RUNTIME_RUNNER.test(interpreter) && JS_RUNNER_SUBCOMMAND.test(arg)) continue;
    }
    if (INTERPRETER.test(arg)) {
      interpreter = arg;
    } else if (interpreter) {
      // env only starts another program, which may be the one that runs a script
      hasScript = !ENV_PROGRAM.test(interpreter);
      interpreter = null;
    }
  }
  return false;
}

/** Shows where each argument starts and ends. */
function quoteArgument(value: string): string {
  return /^[^\s"'`$\\]+$/.test(value) ? value : JSON.stringify(value);
}

/** A damaged file must not stop the user from replacing it. */
function readExistingAgent(dataDir: string): EmailAgent | null {
  try {
    return readEmailAgent(dataDir);
  } catch {
    return null;
  }
}
