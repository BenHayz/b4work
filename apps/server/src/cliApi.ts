import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type BootstrapSpaceProject,
  DEFAULT_DAEMON_PORT,
  type SpaceWithMeta,
  stripTerminalControlChars,
} from "@b4work/contracts";
import { B4WorkCore, classifyStorageError } from "@b4work/core";
import {
  findDaemon,
  formatHttpHost,
  type LiveDaemon,
  parseDaemonPort,
  probeDaemon,
} from "./daemonDiscovery.ts";
import { isId } from "./mcp/ids.ts";
import { isNamed, notFound } from "./mcp/names.ts";

export interface CliConnectionInfo {
  mode: "http" | "sqlite";
  baseUrl?: string;
  token?: string;
  dbPath: string;
  enabledModules?: string[];
  nonDisabledModules?: string[];
  /** Instead of a request to `baseUrl`. */
  send?: (path: string, init: RequestInit) => Response | Promise<Response>;
}

export interface CliConnectionArgs {
  dbPath: string;
  explicitDbFlag?: boolean;
  /** `--db` explicitly requests direct SQLite; `B4WORK_DB_PATH` still checks its own `.pid` daemon. */
  directSqliteOnly?: boolean;
  host?: string;
  port?: string;
  explicitHttpTarget?: boolean;
  preferHostPortOverEnvUrl?: boolean;
  envUrl?: string;
  envToken?: string;
  io?: CliIo;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const DEFAULT_IO: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/**
 * Terminal-safe CLI output. Every human-readable `stdout`, `stderr`, and `line` call strips ANSI
 * escape sequences, control codes (other than `\n` and `\t`), and invisible/bidi characters so
 * titles and notes can never manipulate the terminal. Use `json` / `raw` for machine-readable
 * payloads such as `--json` or `.ics`.
 */
export interface TerminalIo extends CliIo {
  /** Writes machine-readable output untouched (e.g. `--json` or raw `.ics`). */
  raw: (text: string) => void;
  /** Writes formatted JSON (`JSON.stringify(value, null, 2)` + newline), untouched. */
  json: (value: unknown) => void;
  /** Writes one sanitized line, collapsing embedded newlines to spaces. */
  line: (text: string) => void;
}

export function createTerminalIo(io: CliIo = DEFAULT_IO): TerminalIo {
  return {
    stdout: (text) => io.stdout(stripTerminalControlChars(text)),
    stderr: (text) => io.stderr(stripTerminalControlChars(text)),
    raw: (text) => io.stdout(text),
    json: (value) => io.stdout(toJson(value)),
    line: (text) => io.stdout(`${stripTerminalControlChars(text).replace(/\n/g, " ")}\n`),
  };
}

function readExistingDaemonToken(dbPath: string, explicitEnvToken?: string): string | null {
  if (explicitEnvToken && explicitEnvToken.trim().length > 0) {
    return explicitEnvToken.trim();
  }
  const tokenPath = join(dirname(resolve(dbPath)), "daemon.token");
  if (!existsSync(tokenPath)) return null;
  try {
    const raw = readFileSync(tokenPath, "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

function readModuleIds(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((m): m is string => typeof m === "string") : undefined;
}

/**
 * Picks how a command reaches the workspace: through the running daemon, or straight to the database
 * file when none is running. Throws rather than bypass a daemon that is running but unusable.
 */
export async function resolveCliConnection(options: {
  dbPath: string;
  explicitDbFlag: boolean;
  directSqliteOnly?: boolean;
  host?: string;
  port?: string;
  explicitHttpTarget: boolean;
  preferHostPortOverEnvUrl?: boolean;
  envUrl?: string;
  envToken?: string;
}): Promise<CliConnectionInfo> {
  const { dbPath } = options;
  // `--db` without a daemon address always means that file, never a daemon that may serve another one.
  const bypassDaemon = options.directSqliteOnly ?? options.explicitDbFlag;
  const effectiveExplicitHttp = options.directSqliteOnly
    ? options.explicitHttpTarget &&
      Boolean(options.preferHostPortOverEnvUrl || options.host?.trim() || options.port?.trim())
    : options.explicitHttpTarget;
  if (bypassDaemon && !effectiveExplicitHttp) return { mode: "sqlite", dbPath };

  const token = readExistingDaemonToken(dbPath, options.envToken) ?? "";
  const daemon = effectiveExplicitHttp
    ? await connectToExplicitDaemon(options, token)
    : await findDaemon({
        dbPath,
        token,
        advice: `Nothing was read or changed. To use the database file directly, add --db ${dbPath}`,
      });
  if (!daemon) return { mode: "sqlite", dbPath };
  return {
    mode: "http",
    baseUrl: daemon.url,
    token,
    dbPath,
    enabledModules: readModuleIds(daemon.health.enabledModules),
    nonDisabledModules: readModuleIds(daemon.health.nonDisabledModules),
  };
}

async function connectToExplicitDaemon(
  options: { host?: string; port?: string; preferHostPortOverEnvUrl?: boolean; envUrl?: string },
  token: string,
): Promise<LiveDaemon> {
  const host = options.host?.trim() || "127.0.0.1";
  const parsedPort = parseDaemonPort(options.port, "--port / B4WORK_PORT");
  const port = parsedPort ?? DEFAULT_DAEMON_PORT;
  const envUrl = options.preferHostPortOverEnvUrl ? undefined : options.envUrl?.trim();
  const url = (envUrl || `http://${formatHttpHost(host)}:${port}`).replace(/\/+$/, "");
  if (!token) {
    throw new Error(
      `No daemon token found for ${url}. Set B4WORK_TOKEN or start the daemon first.`,
    );
  }
  const probe = await probeDaemon(url, token);
  if (probe.status === "ok") return { url, health: probe.health };
  const failure = probe.status === "unauthorized" ? "Authentication failed" : "Could not connect";
  throw new Error(`${failure}: ${probe.problem}.`);
}

export async function httpJson<T>(
  conn: CliConnectionInfo,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const send = conn.send ?? ((to, options) => fetch(`${conn.baseUrl}${to}`, options));
  const res = await send(path, {
    ...init,
    headers: {
      authorization: `Bearer ${conn.token}`,
      "content-type": "application/json",
      "x-b4work-actor-type": "user",
      "x-b4work-actor-id": "cli",
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    const err = new Error(body.error ?? `HTTP ${res.status}`) as Error & {
      status?: number;
      code?: string;
    };
    err.status = res.status;
    err.code = body.code;
    throw err;
  }
  return (await res.json()) as T;
}

export async function httpText(
  conn: CliConnectionInfo,
  path: string,
  init?: RequestInit,
): Promise<string> {
  const send = conn.send ?? ((to, options) => fetch(`${conn.baseUrl}${to}`, options));
  const res = await send(path, {
    ...init,
    headers: {
      authorization: `Bearer ${conn.token}`,
      "x-b4work-actor-type": "user",
      "x-b4work-actor-id": "cli",
      ...(init?.headers as Record<string, string> | undefined),
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    const err = new Error(body.error ?? `HTTP ${res.status}`) as Error & {
      status?: number;
      code?: string;
    };
    err.status = res.status;
    err.code = body.code;
    throw err;
  }
  return await res.text();
}

/** What a command can do with B4Work, whether it is running or not. */
export interface CliApi {
  /** Through the app that is running, or in the data file itself. */
  source: CliConnectionInfo["mode"];
  get<T>(path: string, query?: Record<string, string | undefined>): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  patch<T>(path: string, body: unknown): Promise<T>;
  delete<T>(path: string): Promise<T>;
  close(): void;
}

async function openCliApi(args: CliConnectionArgs): Promise<CliApi> {
  const conn = await resolveCliConnection({
    ...args,
    explicitDbFlag: Boolean(args.explicitDbFlag),
    directSqliteOnly: args.directSqliteOnly,
    explicitHttpTarget: Boolean(args.explicitHttpTarget),
  });
  if (conn.mode === "http") return createCliApi(conn, () => {});
  if (args.explicitDbFlag && !existsSync(conn.dbPath)) {
    throw new Error(`There is no data file at ${conn.dbPath}`);
  }
  // Works on the data file with the same code and rules
  const { createApp } = await import("./app.ts");
  const core = new B4WorkCore(conn.dbPath, { allowMigrate: false });
  const token = randomUUID();
  const app = createApp(core, { authToken: token });
  const send = (path: string, init: RequestInit) => app.request(path, init);
  return createCliApi({ ...conn, token, send }, () => core.close());
}

function createCliApi(conn: CliConnectionInfo, close: () => void): CliApi {
  return {
    source: conn.mode,
    get: (path, query = {}) => {
      const given = Object.entries(query).filter((entry): entry is [string, string] =>
        Boolean(entry[1]),
      );
      const search = new URLSearchParams(given);
      return httpJson(conn, search.size > 0 ? `${path}?${search}` : path);
    },
    post: (path, body) => httpJson(conn, path, { method: "POST", body: JSON.stringify(body) }),
    patch: (path, body) => httpJson(conn, path, { method: "PATCH", body: JSON.stringify(body) }),
    delete: (path) => httpJson(conn, path, { method: "DELETE" }),
    close,
  };
}

/** Runs a command that prints one text, or else what went wrong. Gives its exit code. */
export async function runWithCliApi(
  args: CliConnectionArgs & { json?: boolean },
  run: (api: CliApi) => Promise<string>,
): Promise<number> {
  const io = createTerminalIo(args.io);
  let api: CliApi | undefined;
  try {
    api = await openCliApi(args);
    const out = await run(api);
    if (args.json) io.raw(out);
    else io.stdout(out);
    return 0;
  } catch (err) {
    const storage = classifyStorageError(err, { dbPath: args.dbPath, operation: "open" });
    io.stderr(`${storage ? storage.message : err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    api?.close();
  }
}

/** The Space that someone means by its name, its slug or its ID. */
export function findSpaceId(spaces: readonly SpaceWithMeta[], given: string): string {
  const found = spaces.find(
    ({ space }) => space.id === given || space.slug === given || isNamed(space.name, given),
  );
  if (found) return found.space.id;
  throw notFound(
    "Space",
    given,
    spaces.map(({ space }) => space.name),
  );
}

/** The Project someone means by its ID/prefix, slug, or name (optionally narrowed to one Space). */
export function findProjectInSpaces(
  spaces: readonly SpaceWithMeta[],
  given: string,
  spaceId?: string,
): BootstrapSpaceProject {
  const scopedSpaces = spaceId ? spaces.filter(({ space }) => space.id === spaceId) : spaces;
  const projects = scopedSpaces.flatMap((entry) => entry.projects ?? []);
  const byId = projects.filter((p) => isId(p.id, given));
  if (byId.length === 1 && byId[0]) return byId[0];
  if (byId.length > 1) {
    throw new Error(`Several projects match "${given}". Use more characters of the ID.`);
  }
  const matched = projects.filter((p) => p.slug === given || isNamed(p.name, given));
  if (new Set(matched.map((p) => p.spaceId)).size > 1) {
    throw new Error(`Several Spaces have a project called "${given}". Pass --space <name>.`);
  }
  const found = matched.find((p) => p.archivedAt === null) ?? matched[0];
  if (found) return found;
  const spaceName = spaceId
    ? spaces.find(({ space }) => space.id === spaceId)?.space.name
    : undefined;
  throw notFound(
    "project",
    given,
    projects.filter((p) => p.archivedAt === null).map((p) => p.name),
    spaceName ? ` in ${spaceName}` : "",
  );
}

/** What a command prints with --json. */
export function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
