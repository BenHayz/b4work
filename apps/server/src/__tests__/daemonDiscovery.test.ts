import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type RequestListener, createServer } from "node:http";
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
import { findDaemon } from "../daemonDiscovery.ts";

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
      // biome-ignore lint/performance/noDelete: restoring unset env var cleanly
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    if (prevUserProfile === undefined) {
      // biome-ignore lint/performance/noDelete: restoring unset env var cleanly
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

    const second = start();
    const code = await new Promise((resolve) => second.child.once("exit", resolve));
    expect(code).toBe(1);
    expect(second.stderr()).toContain(`port ${defaultPort} is already in use`);
    expect(second.stderr()).not.toContain("at Server");
    expect(JSON.parse(readFileSync(`${dbPath}.pid`, "utf8"))).toMatchObject({
      pid: first.child.pid,
    });
  });
});
