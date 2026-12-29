import { readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_DAEMON_PORT } from "@b4work/contracts/daemon";
import { isUsualDbPath } from "./paths.ts";

/**
 * Formats a hostname or IP literal for use inside an `http://host:port` URL.
 * Bare IPv6 literals (e.g. `::1`) are wrapped in brackets (`[::1]`), while already-bracketed
 * IPv6 literals, IPv4 addresses, and DNS names are returned trimmed as-is.
 */
export function formatHttpHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * Validates a daemon TCP port from a CLI flag or `B4WORK_PORT`.
 * Returns `undefined` when unset or blank; throws for non-integers, `0`, negative numbers,
 * or values above `65535`.
 */
export function parseDaemonPort(
  raw: string | undefined,
  label = "B4WORK_PORT",
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${label} "${raw}". Expected a number from 1 to 65535.`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > 65_535) {
    throw new Error(`Invalid ${label} "${raw}". Expected a number from 1 to 65535.`);
  }
  return num;
}

/** A daemon is running but cannot be used, so working on the database file would bypass it. */
export class DaemonConnectionError extends Error {}

export interface LiveDaemon {
  url: string;
  health: Record<string, unknown>;
}

export type DaemonProbe =
  | { status: "ok"; health: Record<string, unknown> }
  | {
      status: "unauthorized" | "error" | "timeout" | "unreachable";
      /** What went wrong, as a sentence for the user without its full stop. */
      problem: string;
      /** Structured error code when the daemon returned a JSON error body. */
      code?: string;
      /** Plain-language error message returned by the daemon, if any. */
      serverError?: string;
    };

export async function probeDaemon(
  baseUrl: string,
  token: string,
  options: { checkDb?: boolean } = {},
): Promise<DaemonProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const path = options.checkDb ? "/api/health?check=db" : "/api/health";
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return {
        status: "unauthorized",
        problem: `The B4Work daemon at ${baseUrl} rejected this token (token mismatch)`,
      };
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: unknown;
        code?: unknown;
      } | null;
      const code = typeof body?.code === "string" ? body.code : undefined;
      const serverError = typeof body?.error === "string" ? body.error.trim() : undefined;
      if (code === "DATABASE_CORRUPT") {
        return {
          status: "error",
          code,
          serverError,
          problem: `B4Work is running at ${baseUrl}, but its database is damaged`,
        };
      }
      if (serverError) {
        return {
          status: "error",
          code,
          serverError,
          problem: serverError.replace(/\.$/, ""),
        };
      }
      return { status: "error", problem: `${baseUrl} answered with HTTP ${res.status}` };
    }
    const health = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (health?.service === "b4work-daemon") return { status: "ok", health };
    return { status: "error", problem: `Something other than B4Work is running at ${baseUrl}` };
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { status: "timeout", problem: `The daemon at ${baseUrl} did not answer in time` };
    }
    return { status: "unreachable", problem: `No B4Work daemon is running at ${baseUrl}` };
  } finally {
    clearTimeout(timer);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The daemon that owns `dbPath`, from the PID file it writes beside the database. */
export function readPidFile(dbPath: string): { pid: number; port: number; url: string } | null {
  let info: { pid?: unknown; host?: unknown; port?: unknown } | null;
  try {
    info = JSON.parse(readFileSync(`${dbPath}.pid`, "utf8"));
  } catch {
    return null;
  }
  const pid = Number(info?.pid);
  const port = Number(info?.port);
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;

  const bindHost = typeof info?.host === "string" ? info.host.replace(/^\[|\]$/g, "") : "";
  // Wildcard binds are not connectable addresses; reach them over loopback.
  const host =
    bindHost === "" || bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost === "::" ? "::1" : bindHost;
  return { pid, port, url: `http://${formatHttpHost(host)}:${port}` };
}

/** Same, but only when it answers: after a crash, its number may belong to another program. */
export async function findOwnDaemon(dbPath: string): Promise<ReturnType<typeof readPidFile>> {
  const daemon = readPidFile(dbPath);
  if (!daemon) return null;
  const { status } = await probeDaemon(daemon.url, "");
  return status === "unauthorized" || status === "timeout" ? daemon : null;
}

/** Ends the daemon that owns `dbPath`, however it was started. Returns false when none is running. */
export async function stopDaemon(dbPath: string): Promise<boolean> {
  const daemon = await findOwnDaemon(dbPath);
  if (!daemon) return false;
  process.kill(daemon.pid);
  for (let i = 0; isProcessAlive(daemon.pid); i += 1) {
    if (i === 100) {
      throw new Error(
        `B4Work does not stop. End the process with the number ${daemon.pid} yourself.`,
      );
    }
    await sleep(100);
  }
  // Windows gives it no time to clean up, and keeps its port for a moment
  rmSync(`${dbPath}.pid`, { force: true });
  for (let i = 0; i < 50 && (await whyPortIsTaken(daemon.port)); i += 1) await sleep(100);
  return true;
}

/** The error that a program gets when it wants to use the port, or null when it's free. */
export function whyPortIsTaken(port: number): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", resolve);
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(null)));
  });
}

/**
 * Finds the daemon to use for `dbPath`: the one named in its PID file, and—only for the installed
 * app's usual database (`~/.b4work/state.sqlite`)—the one on the default port. Returns null only
 * when no matching daemon is listening, which is when using the file directly is safe.
 *
 * Non-default `B4WORK_DB_PATH` databases never fall back to probing port 4310, so dev/test
 * databases never contact the installed app's daemon.
 *
 * Throws when a daemon answers but cannot be used. It may be serving a different database, and a
 * write to this file would then land somewhere the user never looks.
 */
export async function findDaemon(options: {
  dbPath: string;
  token: string;
  /** What the user can do about it, added to every error. */
  advice: string;
}): Promise<LiveDaemon | null> {
  const { dbPath, token, advice } = options;
  const ownUrl = readPidFile(dbPath)?.url;
  const defaultUrl = `http://127.0.0.1:${DEFAULT_DAEMON_PORT}`;
  const candidates = isUsualDbPath(dbPath)
    ? [...new Set([ownUrl ?? defaultUrl, defaultUrl])]
    : ownUrl
      ? [ownUrl]
      : [];

  for (const url of candidates) {
    const probe = await probeDaemon(url, token);
    if (probe.status === "ok") return { url, health: probe.health };
    // A PID file can outlive its daemon and name an unrelated process, so only an answer counts.
    if (probe.status === "unreachable") continue;

    const reason =
      probe.status === "unauthorized" && url !== ownUrl
        ? `, so it is probably serving a different database than ${dbPath}`
        : "";
    throw new DaemonConnectionError(`${probe.problem}${reason}. ${advice}`);
  }
  return null;
}
