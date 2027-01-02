import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentConnection, AgentServer } from "@b4work/contracts";
import { B4WorkError } from "@b4work/core";
import {
  applyEdits,
  createScanner,
  type EditResult,
  findNodeAtLocation,
  format as layOut,
  modify,
  type Node,
  type ParseError,
  parse as parseJson,
  parseTree,
} from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import {
  CLI_PATH,
  IS_SOURCE_CHECKOUT,
  isSamePath,
  isUsualDbPath,
  lastingNodePath,
  layoutOf,
} from "./paths.ts";
import { findProgram, PROGRAM_FOLDERS, runProgram } from "./programs.ts";

/** What agents call B4Work. Their users see it in front of its tools. */
const NAME = "b4work";

type Settings = Record<string, unknown>;

/** Where agents keep their settings, so that tests can bring a computer of their own. */
export interface AgentPlace {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  /** Where to look for programs. */
  programFolders: readonly string[];
}

const thisPlace: AgentPlace = {
  platform: process.platform,
  home: homedir(),
  env: process.env,
  programFolders: PROGRAM_FOLDERS,
};

/** An agent, and how it knows about the MCP servers it can use. */
interface Agent {
  id: string;
  name: string;
  isInstalled(): boolean;
  /** Its settings for B4Work, if it has any. */
  read(): Settings | null;
  /** Null removes B4Work from its settings. */
  write(entry: Settings | null): void | Promise<void>;
}

/** What agents run to work with the data in `dbPath`. */
export function agentServerFor(
  dbPath: string,
  options: { home?: string; platform?: NodeJS.Platform; isSourceCheckout?: boolean } = {},
): AgentServer {
  const resolved = resolve(dbPath);
  const isUsual = isUsualDbPath(
    resolved,
    options.home ?? homedir(),
    options.platform ?? process.platform,
  );
  const installed = layoutOf(resolved).command;
  const useInstalled = isUsual && existsSync(installed);
  const isSource = options.isSourceCheckout ?? IS_SOURCE_CHECKOUT;
  const env: Record<string, string> = {};
  if (!isUsual) env.B4WORK_DB_PATH = resolved;
  if (isSource && isUsual && !useInstalled) env.B4WORK_ALLOW_INSTALLED = "1";
  return {
    command: lastingNodePath(),
    args: [useInstalled ? installed : CLI_PATH, "mcp"],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export interface AgentConnectionOptions {
  /** Explicitly replace or remove an entry that belongs to another B4Work. */
  replace?: boolean;
}

type AgentState =
  | { status: "none" }
  | { status: "invalid" }
  | { status: "connected" }
  | { status: "outdated" }
  | { status: "other"; otherDataDir: string };

function expandHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

/** Which database file an MCP server entry targets, defaulting to `<home>/.b4work/state.sqlite`. */
function dbPathOf(entry: Settings, place: AgentPlace): string {
  const defaultDbPath = resolve(join(place.home, ".b4work", "state.sqlite"));
  const env = entry.env;
  if (env && typeof env === "object" && !Array.isArray(env)) {
    const configured = (env as Record<string, unknown>).B4WORK_DB_PATH;
    if (typeof configured === "string" && configured.trim() !== "") {
      return resolve(expandHome(configured.trim(), place.home));
    }
  }
  if (Array.isArray(entry.args)) {
    for (let i = 0; i < entry.args.length; i += 1) {
      const arg = entry.args[i];
      if (arg === "--db") {
        const next = entry.args[i + 1];
        if (typeof next === "string" && next.trim() !== "") {
          return resolve(expandHome(next.trim(), place.home));
        }
      } else if (typeof arg === "string" && arg.startsWith("--db=")) {
        const value = arg.slice("--db=".length).trim();
        if (value) return resolve(expandHome(value, place.home));
      }
    }
  }
  return defaultDbPath;
}

/** Connects the agents on this computer to B4Work, by adding it to their own settings. */
export function agentConnections(server: AgentServer, place: AgentPlace = thisPlace) {
  const agents = agentsIn(place);
  const ownDbPath = dbPathOf(server as unknown as Settings, place);
  const ownScript = server.args[0];
  const isSourceRun = typeof ownScript === "string" && ownScript.endsWith(".ts");

  function getAgent(id: string): Agent {
    const agent = agents.find((candidate) => candidate.id === id);
    if (agent) return agent;
    const known = agents.map((candidate) => candidate.id).join(", ");
    throw new B4WorkError("NOT_FOUND", `B4Work doesn't know "${id}". It knows ${known}.`);
  }

  function inspect(agent: Agent): AgentState {
    let entry: Settings | null;
    try {
      entry = agent.read();
    } catch {
      return { status: "invalid" }; // What's wrong with its settings shows when someone connects or disconnects it
    }
    if (!entry) return { status: "none" };
    const entryDbPath = dbPathOf(entry, place);
    if (!isSamePath(entryDbPath, ownDbPath, place.platform)) {
      return { status: "other", otherDataDir: dirname(entryDbPath) };
    }
    const [program, ...args] = [entry.command, entry.args].flat();
    const isThere = typeof program === "string" && (!isAbsolute(program) || existsSync(program));
    if (isThere && args.includes(ownScript)) return { status: "connected" };
    // A source checkout must not silently hijack a working installed release entry
    const entryScript = args.find((arg): arg is string => typeof arg === "string");
    if (isSourceRun && isThere && entryScript?.endsWith(".mjs") && existsSync(entryScript)) {
      return { status: "other", otherDataDir: dirname(entryDbPath) };
    }
    return { status: "outdated" };
  }

  const show = (agent: Agent): AgentConnection => {
    const state = inspect(agent);
    return {
      id: agent.id,
      name: agent.name,
      isInstalled: agent.isInstalled(),
      status: state.status === "invalid" ? "none" : state.status,
      ...(state.status === "other" ? { otherDataDir: state.otherDataDir } : {}),
    };
  };

  return {
    server,
    list: () => agents.map(show),
    async connect(id: string, options: AgentConnectionOptions = {}): Promise<AgentConnection> {
      const agent = getAgent(id);
      const state = inspect(agent);
      if (state.status === "other" && !options.replace) {
        throw new B4WorkError(
          "CONFLICT",
          `${agent.name}: already connected to the B4Work in ${state.otherDataDir}. B4Work left those settings as they were.`,
          { otherDataDir: state.otherDataDir },
        );
      }
      if (state.status !== "connected") await agent.write({ ...server });
      return show(agent);
    },
    async disconnect(id: string, options: AgentConnectionOptions = {}): Promise<AgentConnection> {
      const agent = getAgent(id);
      const state = inspect(agent);
      if (state.status === "other" && !options.replace) {
        throw new B4WorkError(
          "CONFLICT",
          `${agent.name}: connected to the B4Work in ${state.otherDataDir}, not this one. B4Work left those settings as they were.`,
          { otherDataDir: state.otherDataDir },
        );
      }
      if (state.status !== "none") await agent.write(null);
      return show(agent);
    },
  };
}
export type AgentConnector = ReturnType<typeof agentConnections>;

function agentsIn(place: AgentPlace): Agent[] {
  const { home, env } = place;
  const claude = claudeFolder(place);
  const codex = env.CODEX_HOME || join(home, ".codex");
  const copilot = env.COPILOT_HOME || join(home, ".copilot");
  const antigravity = join(home, ".gemini/config");
  const gemini = join(home, ".gemini/settings.json");
  return [
    claudeCode(place),
    withSettings(
      "claude-desktop",
      "Claude Desktop",
      claude,
      join(claude, "claude_desktop_config.json"),
    ),
    withSettings("codex", "Codex and ChatGPT", codex, join(codex, "config.toml")),
    withSettings("cursor", "Cursor", join(home, ".cursor"), join(home, ".cursor/mcp.json")),
    withSettings("copilot", "GitHub Copilot", copilot, join(copilot, "mcp-config.json"), {
      type: "local",
      tools: ["*"],
    }),
    withSettings("antigravity", "Antigravity", antigravity, join(antigravity, "mcp_config.json")),
    withSettings("gemini", "Gemini CLI", gemini, gemini),
  ];
}

/** The folder of the Claude app for computers. */
function claudeFolder({ platform, home, env }: AgentPlace): string {
  if (platform === "darwin") return join(home, "Library/Application Support/Claude");
  if (platform !== "win32") return join(env.XDG_CONFIG_HOME || join(home, ".config"), "Claude");
  // Windows gives apps from its store a folder of their own, and hides the usual one from them
  const packages = join(env.LOCALAPPDATA || join(home, "AppData/Local"), "Packages");
  const app = existsSync(packages)
    ? readdirSync(packages).find((name) => name.startsWith("Claude_"))
    : undefined;
  if (app) return join(packages, app, "LocalCache/Roaming/Claude");
  return join(env.APPDATA || join(home, "AppData/Roaming"), "Claude");
}

/**
 * Claude Code rewrites its settings all the time, so only its own command can change them without
 * losing something.
 */
function claudeCode({ home, env, programFolders }: AgentPlace): Agent {
  const file = join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
  const find = () => findProgram("claude", programFolders);
  const read = () => entryIn(readSettings(file, json), "mcpServers");

  function readOrThrow(): Settings | null {
    try {
      return read();
    } catch (err) {
      const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
      throw new B4WorkError(
        "CONFLICT",
        `B4Work left the settings of Claude Code as they were, because it couldn't change ${file}: ${reason}`,
      );
    }
  }

  const formatManualCommand = (...args: string[]) =>
    ["claude", "mcp", ...args].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" ");

  async function run(program: string, ...args: string[]): Promise<void> {
    const { ok, output } = await runProgram(program, ["mcp", ...args], { env });
    if (!ok) throw new B4WorkError("CONFLICT", `Claude Code didn't do that. ${output}`.trim());
  }

  return {
    id: "claude-code",
    name: "Claude Code",
    isInstalled: () => find() !== null || existsSync(file),
    read,
    async write(entry) {
      const existing = readOrThrow();
      const removeArgs = ["remove", NAME, "--scope", "user"];
      const addArgs = entry
        ? (() => {
            const { command, args, env: variables = {} } = entry as unknown as AgentServer;
            const options = Object.entries(variables).flatMap(([key, value]) => [
              "-e",
              `${key}=${value}`,
            ]);
            return ["add", NAME, "--scope", "user", ...options, "--", command, ...args];
          })()
        : null;

      const program = find();
      if (!program) {
        if (!addArgs) {
          if (!existing) return;
          throw new B4WorkError(
            "CONFLICT",
            `B4Work can't find the claude command. In a terminal, run: ${formatManualCommand(...removeArgs)}`,
          );
        }
        const manual = existing
          ? `${formatManualCommand(...removeArgs)} && ${formatManualCommand(...addArgs)}`
          : formatManualCommand(...addArgs);
        throw new B4WorkError(
          "CONFLICT",
          `B4Work can't find the claude command. In a terminal, run: ${manual}`,
        );
      }

      if (existing) await run(program, ...removeArgs);
      if (!addArgs) return;
      await run(program, ...addArgs);
    },
  };
}

/** An agent with a file that lists its MCP servers. */
function withSettings(
  id: string,
  name: string,
  /** Is there once the agent has been used on this computer. */
  sign: string,
  file: string,
  /** What it wants to know about a server besides how to start it. */
  more: Settings = {},
): Agent {
  const [format, list] = file.endsWith(".toml")
    ? ([toml, "mcp_servers"] as const)
    : ([json, "mcpServers"] as const);
  return {
    id,
    name,
    isInstalled: () => existsSync(sign),
    read: () => entryIn(readSettings(file, format), list),
    write(entry) {
      const wanted = entry && { ...more, ...entry };
      try {
        changeSettings(file, format, list, wanted);
      } catch (err) {
        const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
        throw new B4WorkError(
          "CONFLICT",
          `B4Work left the settings of ${name} as they were, because it couldn't change ${file}: ${reason}`,
        );
      }
    },
  };
}

function entryIn(settings: Settings, list: string): Settings | null {
  const servers = settings[list] as Settings | undefined;
  return (servers?.[NAME] as Settings | undefined) ?? null;
}

const readSettings = (file: string, format: Format): Settings =>
  existsSync(file) ? format.parse(readFileSync(file, "utf8")) : {};

/** Adds B4Work to the list in the file, or removes it with `null`. All else stays as it is. */
function changeSettings(file: string, format: Format, list: string, entry: Settings | null): void {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const before = format.parse(text);
  const changed = format.change(text, list, entry);

  const others = (settings: Settings) => {
    const { [list]: servers, ...rest } = settings;
    const { [NAME]: _b4work, ...otherServers } = (servers ?? {}) as Settings;
    return { ...rest, [list]: otherServers };
  };
  const isAsWanted = () => {
    try {
      const after = format.parse(changed);
      const hasEntry = isDeepStrictEqual(entryIn(after, list), entry);
      return hasEntry && isDeepStrictEqual(others(after), others(before));
    } catch {
      return false;
    }
  };
  if (!isAsWanted()) throw new Error("it is written in a way that B4Work doesn't know.");
  replaceSettings(file, changed);
}

/** Replaces the file at once, so that the agent never reads half of it. */
function replaceSettings(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  // People keep settings in a folder of their own, with a link to them where the agent looks
  const target = existsSync(file) ? realpathSync(file) : file;
  const hasTarget = existsSync(target);
  const mode = hasTarget ? statSync(target).mode & 0o777 : 0o600;
  const temporary = `${target}.b4work-new-${randomUUID()}`;
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(temporary, flags, mode);
  try {
    try {
      writeFileSync(fd, text, "utf8");
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32" && hasTarget) chmodSync(temporary, mode);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** How settings are written down. */
interface Format {
  parse(text: string): Settings;
  /** Sets B4Work in the list, or removes it with `null`, and keeps the comments and the layout. */
  change(text: string, list: string, entry: Settings | null): string;
}

const lineEnding = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

/** Some agents also allow comments in it. */
const json: Format = {
  parse(text) {
    const errors: ParseError[] = [];
    const settings = parseJson(text.trim() || "{}", errors, { allowTrailingComma: true });
    if (errors.length > 0 || typeof settings !== "object" || !settings || Array.isArray(settings)) {
      throw new Error("it isn't valid JSON.");
    }
    return settings;
  },
  change(text, list, entry) {
    if (!entry) return applyEdits(text, removalOf(text, [list, NAME]));
    const current = text.trim() ? text : `{}${lineEnding(text)}`;
    // In front of the others, so that every comment stays next to what it's about
    const [edit] = modify(current, [list, NAME], entry, { getInsertionIndex: () => 0 });
    if (!edit) return current;
    const added = applyEdits(current, [edit]);

    const isOneLine = !/\n./.test(current);
    const range = isOneLine
      ? { offset: 0, length: added.trimEnd().length }
      : { offset: edit.offset - 1, length: edit.content.length + 2 };
    const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? "  ";
    const edits = layOut(added, range, {
      insertSpaces: !indent.includes("\t"),
      tabSize: indent.length,
      eol: lineEnding(text),
    });
    return applyEdits(added, edits);
  },
};

/** Takes an entry out of JSON, with one comma. The comments around it stay. */
function removalOf(text: string, path: string[]): EditResult {
  const root = parseTree(text);
  const entry = root && findNodeAtLocation(root, path)?.parent;
  if (!entry) return [];
  const siblings = entry.parent?.children ?? [];
  const comma = commaAfter(text, entry) ?? commaAfter(text, siblings[siblings.indexOf(entry) - 1]);
  const start = text.slice(0, entry.offset).trimEnd().length;
  return [
    { offset: start, length: entry.offset + entry.length - start, content: "" },
    ...(comma === null ? [] : [{ offset: comma, length: 1, content: "" }]),
  ];
}

function commaAfter(text: string, node: Node | undefined): number | null {
  if (!node) return null;
  const scanner = createScanner(text, true); // Skips comments
  scanner.setPosition(node.offset + node.length);
  scanner.scan();
  return text[scanner.getTokenOffset()] === "," ? scanner.getTokenOffset() : null;
}

const toml: Format = {
  parse(text) {
    try {
      return structuredClone(parseToml(text)) as Settings; // As ordinary objects
    } catch {
      throw new Error("it isn't valid TOML.");
    }
  },
  change(text, list, entry) {
    const own = new RegExp(String.raw`^\s*\[\s*${list}\s*\.\s*(["']?)${NAME}\1\s*[.\]]`);
    let isOwn = false;
    // A table goes on until the next one. The comments at its end are about that one.
    const lines = text.split(/\r?\n/).filter((line) => {
      if (/^\s*\[/.test(line)) isOwn = own.test(line);
      return !isOwn || /^\s*#/.test(line);
    });
    const kept = lines.join("\n").trimEnd();
    const table = entry && [`[${list}.${NAME}]`, ...Object.entries(entry).map(tomlLine)].join("\n");
    const parts = [kept, table].filter(Boolean).join("\n\n");
    return `${parts}\n`.replaceAll("\n", lineEnding(text));
  },
};

function tomlLine([key, value]: [string, unknown]): string {
  return `${key} = ${tomlValue(value)}`;
}

/** TOML writes text and numbers the way JSON does. */
function tomlValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (typeof value !== "object" || !value) return JSON.stringify(value);
  return `{ ${Object.entries(value).map(tomlLine).join(", ")} }`;
}
