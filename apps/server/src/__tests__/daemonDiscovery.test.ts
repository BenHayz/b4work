import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { B4WorkCore } from "@b4work/core";
import { getRequestListener } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { runAddCommand } from "../cli-commands.ts";
import { resolveCliConnection } from "../cliApi.ts";
import { findDaemon, formatHttpHost, parseDaemonPort, readPidFile } from "../daemonDiscovery.ts";
import { createDaemonShutdownController } from "../daemonShutdown.ts";

/** Stands in for the default port, so these tests never reach a B4Work that is really running. */
const defaultPort = await vi.hoisted(async () => {
  const { createServer: createNetServer } = await import("node:net");
  return new Promise<number>((resolve) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
});

vi.mock("@b4work/contracts/daemon", () => ({ DEFAULT_DAEMON_PORT: defaultPort }));

const TOKEN = "discovery-test-token-000000";

describe("finding the daemon that serves a database", () => {
  let dir: string;
  let fakeHome: string;
  let usualDb: string;
  let dbPath: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  const cleanups: Array<() => unknown> = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-discovery-"));
    fakeHome = join(dir, "home");
    mkdirSync(join(fakeHome, ".b4work"), { recursive: true });
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    usualDb = join(fakeHome, ".b4work", "state.sqlite");
    dbPath = join(dir, "custom.sqlite");
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    if (prevUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = prevUserProfile;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function listen(handler: RequestListener, port = 0): Promise<number> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    return (server.address() as AddressInfo).port;
  }

  function daemon(port?: number): Promise<number> {
    const core = new B4WorkCore(":memory:");
    cleanups.push(() => core.close());
    return listen(getRequestListener(createApp(core, { authToken: TOKEN }).fetch), port);
  }

  /** What a daemon writes beside its database. Uses this process as one that is certainly alive. */
  function writePidFile(port: number): void {
    writeFileSync(`${dbPath}.pid`, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port }));
  }

  const connect = (extra: Partial<Parameters<typeof resolveCliConnection>[0]> = {}) =>
    resolveCliConnection({
      dbPath,
      explicitDbFlag: false,
      explicitHttpTarget: false,
      envToken: TOKEN,
      ...extra,
    });

  it("uses the daemon serving this database, whatever port it is on", async () => {
    const port = await daemon();
    writePidFile(port);
    expect(await connect()).toMatchObject({ mode: "http", baseUrl: `http://127.0.0.1:${port}` });
  });

  it("uses the daemon on the default port for the usual DB when there is no PID file", async () => {
    await daemon(defaultPort);
    expect(await connect({ dbPath: usualDb })).toMatchObject({
      mode: "http",
      baseUrl: `http://127.0.0.1:${defaultPort}`,
      enabledModules: expect.arrayContaining(["today"]),
    });
  });

  it("never probes the default port for a non-default B4WORK_DB_PATH", async () => {
    let defaultPortHits = 0;
    await listen((_req, res) => {
      defaultPortHits += 1;
      res.writeHead(401).end();
    }, defaultPort);

    expect(await findDaemon({ dbPath, token: TOKEN, advice: "test" })).toBeNull();
    expect(await connect()).toEqual({ mode: "sqlite", dbPath });
    expect(defaultPortHits).toBe(0);

    // A stale/unreachable PID file on a custom DB still never falls back to the default port
    const deadPort = await listen(() => {});
    await cleanups.pop()?.();
    writePidFile(deadPort);
    expect(await findDaemon({ dbPath, token: TOKEN, advice: "test" })).toBeNull();
    expect(defaultPortHits).toBe(0);
  });

  it("works on the file when no daemon is running", async () => {
    expect(await connect()).toEqual({ mode: "sqlite", dbPath });
  });

  it("treats a PID file left behind by a crash as no daemon, even if its PID was reused", async () => {
    const port = await listen(() => {});
    await cleanups.pop()?.();
    writePidFile(port);
    expect(await connect()).toEqual({ mode: "sqlite", dbPath });
  });

  it("stops instead of bypassing a running daemon it cannot use", async () => {
    writePidFile(await daemon());
    await expect(connect({ envToken: "some-other-token" })).rejects.toThrow(/token mismatch/);

    writePidFile(await listen((_req, res) => res.writeHead(500).end()));
    await expect(connect()).rejects.toThrow(/answered with HTTP 500/);

    writePidFile(await listen((_req, res) => res.end('{"ok":true}')));
    await expect(connect()).rejects.toThrow(/Something other than B4Work is running/);

    writePidFile(await listen(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const hung = expect(connect()).rejects.toThrow(/did not answer in time/);
    vi.advanceTimersByTime(2500);
    await hung;
  });

  it("does not write to the usual database when the running app on the default port uses a different one", async () => {
    await daemon(defaultPort);
    let stderr = "";
    const io = {
      stdout: () => {},
      stderr: (text: string) => {
        stderr += text;
      },
    };
    // No token file sits beside the usual database, so the daemon on the default port is not its own.
    expect(await runAddCommand({ rawText: "Buy milk", dbPath: usualDb, io })).toBe(1);
    expect(stderr).toContain(`probably serving a different database than ${usualDb}`);
    expect(stderr).toContain(`--db ${usualDb}`);
    expect(existsSync(usualDb)).toBe(false);

    expect(
      await runAddCommand({ rawText: "Buy milk", dbPath: usualDb, explicitDbFlag: true, io }),
    ).toBe(0);
    expect(existsSync(usualDb)).toBe(true);
  });

  it("still fails clearly when the address was given explicitly", async () => {
    const port = await daemon();
    const at = { explicitHttpTarget: true, port: String(port) };
    expect(await connect(at)).toMatchObject({ mode: "http" });
    await expect(connect({ ...at, envToken: "some-other-token" })).rejects.toThrow(
      /Authentication failed/,
    );
    await expect(connect({ ...at, envToken: undefined })).rejects.toThrow(/No daemon token found/);
    await expect(connect({ ...at, port: String(defaultPort) })).rejects.toThrow(
      /Could not connect: No B4Work daemon is running/,
    );
  });

  it("keeps the PID file of the running daemon when a second one cannot start", async () => {
    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const start = (): { child: ChildProcess; stderr: () => string } => {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith("B4WORK_")),
      );
      const child = spawn(process.execPath, [entry], {
        env: { ...env, B4WORK_DB_PATH: dbPath, B4WORK_PORT: String(defaultPort) },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      cleanups.push(async () => {
        if (child.exitCode !== null) return;
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
      });
      return { child, stderr: () => stderr };
    };

    const first = start();
    await vi.waitFor(() => expect(existsSync(`${dbPath}.pid`)).toBe(true), { timeout: 10_000 });
    // The file promises a daemon that answers, so it must not appear before the port is open.
    expect((await fetch(`http://127.0.0.1:${defaultPort}/api/health`)).status).toBe(401);
    if (process.platform !== "win32") {
      expect(statSync(`${dbPath}.pid`).mode & 0o777).toBe(0o600);
    }

    // Remove the backups folder before starting a second daemon on the occupied port so we can
    // prove EADDRINUSE exits before running ensureDailyBackup() / VACUUM INTO.
    const backupsDir = join(dir, "backups");
    rmSync(backupsDir, { recursive: true, force: true });

    const second = start();
    const code = await new Promise((resolve) => second.child.once("exit", resolve));
    expect(code).toBe(1);
    expect(second.stderr()).toContain(`port ${defaultPort} is already in use`);
    expect(second.stderr()).not.toContain("at Server");
    expect(JSON.parse(readFileSync(`${dbPath}.pid`, "utf8"))).toMatchObject({
      pid: first.child.pid,
      port: defaultPort,
    });
    expect(existsSync(backupsDir) ? readdirSync(backupsDir) : []).toEqual([]);
  });

  it("validates B4WORK_PORT strictly and refuses overwriting a symlinked .pid file", async () => {
    expect(formatHttpHost("::1")).toBe("[::1]");
    expect(formatHttpHost("[::1]")).toBe("[::1]");
    expect(formatHttpHost("2001:db8::1")).toBe("[2001:db8::1]");
    expect(formatHttpHost("127.0.0.1")).toBe("127.0.0.1");
    expect(formatHttpHost("  localhost  ")).toBe("localhost");

    expect(parseDaemonPort(undefined)).toBeUndefined();
    expect(parseDaemonPort("")).toBeUndefined();
    expect(parseDaemonPort("   ")).toBeUndefined();
    expect(parseDaemonPort("4311")).toBe(4311);
    expect(parseDaemonPort("65535")).toBe(65535);
    for (const bad of ["0", "-1", "65536", "NaN", "abc", "4311.5", "1e3"]) {
      expect(() => parseDaemonPort(bad)).toThrow(/Invalid B4WORK_PORT/);
    }

    writeFileSync(
      `${dbPath}.pid`,
      JSON.stringify({ pid: process.pid, host: "::1", port: defaultPort }),
    );
    expect(readPidFile(dbPath)).toEqual({
      pid: process.pid,
      port: defaultPort,
      url: `http://[::1]:${defaultPort}`,
    });
    rmSync(`${dbPath}.pid`, { force: true });

    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("B4WORK_")),
    );

    // 1. Invalid B4WORK_PORT (0, NaN, out-of-range) exits 1 before creating DB or .pid
    for (const badPort of ["0", "NaN", "abc", "70000", "-5"]) {
      const rejectedDb = join(dir, `bad-port-${badPort}.sqlite`);
      const child = spawn(process.execPath, [entry], {
        env: { ...baseEnv, B4WORK_DB_PATH: rejectedDb, B4WORK_PORT: badPort },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      const code = await new Promise((resolve) => child.once("exit", resolve));
      expect(code, `B4WORK_PORT=${badPort}`).toBe(1);
      expect(stderr, `B4WORK_PORT=${badPort}`).toContain("Invalid B4WORK_PORT");
      expect(existsSync(`${rejectedDb}.pid`)).toBe(false);
      expect(existsSync(rejectedDb)).toBe(false);
    }

    // 2. Pre-existing symlink at <dbPath>.pid must NEVER be followed or clobbered
    if (process.platform !== "win32") {
      const symlinkDb = join(dir, "symlink-pid.sqlite");
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "do-not-overwrite", "utf8");
      symlinkSync(victim, `${symlinkDb}.pid`);

      const child = spawn(process.execPath, [entry], {
        env: { ...baseEnv, B4WORK_DB_PATH: symlinkDb, B4WORK_PORT: String(defaultPort) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        output += String(chunk);
      });
      cleanups.push(async () => {
        if (child.exitCode !== null) return;
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGTERM");
        await exited;
      });

      await vi.waitFor(() => expect(output).toContain("B4Work"), { timeout: 10_000 });
      expect(readFileSync(victim, "utf8")).toBe("do-not-overwrite");
      expect(output).toContain("Refusing to overwrite symbolic link");
    }
  });

  it("drains background jobs before closing SQLite on shutdown, bounded by timeout and immediate on second signal", async () => {
    const events: string[] = [];
    let releaseJob!: () => void;
    const shutdown = createDaemonShutdownController({
      stopBackground: () => events.push("stop"),
      closeServer: async () => {
        events.push("server-closed");
      },
      getDrainPromises: () => [
        new Promise<void>((res) => {
          releaseJob = () => {
            events.push("job-drained");
            res();
          };
        }),
      ],
      finishShutdown: () => events.push("core-closed"),
      forceShutdownNow: () => events.push("force-now"),
      drainTimeoutMs: 500,
    });

    shutdown();
    await new Promise((r) => setTimeout(r, 20));
    // Server already closed, but finishShutdown MUST wait for background job drain!
    expect(events).toEqual(["stop", "server-closed"]);

    releaseJob();
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(["stop", "server-closed", "job-drained", "core-closed"]);

    // Bounded timeout: a hung background job still triggers finishShutdown once drainTimeoutMs elapses
    const hungEvents: string[] = [];
    const hungShutdown = createDaemonShutdownController({
      stopBackground: () => hungEvents.push("stop"),
      closeServer: async () => {
        hungEvents.push("server-closed");
      },
      getDrainPromises: () => [new Promise(() => {})],
      finishShutdown: () => hungEvents.push("core-closed"),
      forceShutdownNow: () => hungEvents.push("force-now"),
      drainTimeoutMs: 40,
    });
    hungShutdown();
    await new Promise((r) => setTimeout(r, 90));
    expect(hungEvents).toEqual(["stop", "server-closed", "core-closed"]);

    // Second signal forces immediate exit without waiting
    const doubleEvents: string[] = [];
    const doubleShutdown = createDaemonShutdownController({
      stopBackground: () => doubleEvents.push("stop"),
      closeServer: () => new Promise(() => {}),
      getDrainPromises: () => [new Promise(() => {})],
      finishShutdown: () => doubleEvents.push("core-closed"),
      forceShutdownNow: () => doubleEvents.push("force-now"),
      drainTimeoutMs: 5_000,
    });
    doubleShutdown();
    doubleShutdown();
    expect(doubleEvents).toEqual(["stop", "force-now"]);
  });
});
