#!/usr/bin/env node
// Starts the B4Work dev daemon and Vite web server together, picking free ports when 4311 or 5173
// are already held by another worktree so concurrent checkouts never cross-talk or show a locked page.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import net from "node:net";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
export const INSTALLED_DAEMON_PORT = 4310;
export const DEFAULT_DEV_DAEMON_PORT = 4311;
export const DEFAULT_DEV_WEB_PORT = 5173;

function parsePort(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

function canListen(port, host) {
  return new Promise((resolveFree) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err) => {
      // If IPv6 loopback isn't enabled on this host, don't block port selection on ::1.
      if (host === "::1" && (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")) {
        resolveFree(true);
        return;
      }
      resolveFree(false);
    });
    server.listen(port, host, () => {
      server.close(() => resolveFree(true));
    });
  });
}

/** True when `port` can be bound on loopback (and IPv6 loopback when `checkIpv6` is set). */
export async function isPortFree(port, { checkIpv6 = false } = {}) {
  if (!(await canListen(port, "127.0.0.1"))) return false;
  if (checkIpv6 && !(await canListen(port, "::1"))) return false;
  return true;
}

export function findEphemeralPort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

/**
 * Picks `preferred` if free (and not in `avoid`), otherwise scans upward for a nearby free port,
 * falling back to an OS-assigned ephemeral port.
 */
export async function pickFreePort({
  preferred,
  avoid = new Set([INSTALLED_DAEMON_PORT]),
  scanSpan = 30,
  checkIpv6 = false,
  isFree = isPortFree,
  findEphemeral = findEphemeralPort,
}) {
  for (let offset = 0; offset <= scanSpan; offset += 1) {
    const candidate = preferred + offset;
    if (candidate > 65_535 || avoid.has(candidate)) continue;
    if (await isFree(candidate, { checkIpv6 })) {
      return { port: candidate, usedFallback: candidate !== preferred };
    }
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = await findEphemeral();
    if (!avoid.has(candidate) && (await isFree(candidate, { checkIpv6 }))) {
      return { port: candidate, usedFallback: candidate !== preferred };
    }
  }
  throw new Error(`Could not find a free local port near ${preferred}.`);
}

/** Resolves non-colliding daemon and web dev ports, respecting explicit env overrides. */
export async function resolveDevPorts({
  env = process.env,
  isFree = isPortFree,
  findEphemeral = findEphemeralPort,
} = {}) {
  const explicitDaemon = env.B4WORK_PORT?.trim() ? parsePort(env.B4WORK_PORT) : null;
  if (env.B4WORK_PORT?.trim() && explicitDaemon === null) {
    throw new Error(
      `Invalid B4WORK_PORT: "${env.B4WORK_PORT}". Expected a port between 1 and 65535.`,
    );
  }
  const explicitWeb = env.B4WORK_WEB_PORT?.trim() ? parsePort(env.B4WORK_WEB_PORT) : null;
  if (env.B4WORK_WEB_PORT?.trim() && explicitWeb === null) {
    throw new Error(
      `Invalid B4WORK_WEB_PORT: "${env.B4WORK_WEB_PORT}". Expected a port between 1 and 65535.`,
    );
  }

  const avoid = new Set([INSTALLED_DAEMON_PORT]);
  if (explicitWeb !== null) avoid.add(explicitWeb);

  const daemon =
    explicitDaemon !== null
      ? { port: explicitDaemon, usedFallback: false }
      : await pickFreePort({
          preferred: DEFAULT_DEV_DAEMON_PORT,
          avoid,
          checkIpv6: false,
          isFree,
          findEphemeral,
        });

  const webAvoid = new Set([INSTALLED_DAEMON_PORT, daemon.port]);
  const web =
    explicitWeb !== null
      ? { port: explicitWeb, usedFallback: false }
      : await pickFreePort({
          preferred: DEFAULT_DEV_WEB_PORT,
          avoid: webAvoid,
          checkIpv6: true,
          isFree,
          findEphemeral,
        });

  return {
    daemonPort: daemon.port,
    webPort: web.port,
    usedFallbackDaemonPort: daemon.usedFallback,
    usedFallbackWebPort: web.usedFallback,
  };
}

function isDirectRun(argvPath, moduleUrl = import.meta.url) {
  if (!argvPath) return false;
  const selfPath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(selfPath);
  } catch {
    return resolve(argvPath) === resolve(selfPath);
  }
}

export function wireChildLifecycle(child, proc = process) {
  const forward = (signal) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  };
  const onSigInt = () => forward("SIGINT");
  const onSigTerm = () => forward("SIGTERM");
  proc.on("SIGINT", onSigInt);
  proc.on("SIGTERM", onSigTerm);

  const detach = () => {
    proc.off("SIGINT", onSigInt);
    proc.off("SIGTERM", onSigTerm);
  };

  child.on("error", (err) => {
    detach();
    console.error(`Could not start dev server: ${err.message}`);
    proc.exit(1);
  });
  child.on("exit", (code, signal) => {
    detach();
    if (signal) {
      proc.removeAllListeners(signal);
      proc.kill(proc.pid, signal);
      return;
    }
    proc.exit(code ?? 1);
  });
}

async function main() {
  const rootDir = DEFAULT_ROOT;
  const dbPath = process.env.B4WORK_DB_PATH?.trim()
    ? resolve(process.env.B4WORK_DB_PATH.trim())
    : join(rootDir, ".b4work", "dev.sqlite");

  const { daemonPort, webPort, usedFallbackDaemonPort, usedFallbackWebPort } =
    await resolveDevPorts();

  const note =
    usedFallbackDaemonPort || usedFallbackWebPort
      ? " (default dev port was busy — using free ports for this checkout)"
      : "";
  console.log(
    [
      `Starting B4Work dev for ${basename(rootDir)}${note}:`,
      `  Web app:  http://localhost:${webPort}`,
      `  Daemon:   http://127.0.0.1:${daemonPort}`,
      `  Database: ${dbPath}`,
    ].join("\n"),
  );

  const child = spawn("pnpm", ["exec", "turbo", "run", "dev", "--concurrency=12"], {
    cwd: rootDir,
    stdio: "inherit",
    shell: process.platform === "win32",
    env: {
      ...process.env,
      B4WORK_PORT: String(daemonPort),
      B4WORK_WEB_PORT: String(webPort),
      B4WORK_ALLOW_DEV_VITE: "1",
      B4WORK_DB_PATH: dbPath,
    },
  });

  wireChildLifecycle(child);
}

if (isDirectRun(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
