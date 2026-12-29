import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { B4WorkCore, listBackups, verifySqliteBackup } from "@b4work/core";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { assertNotInstalledFromCheckout, InstalledTargetBlockedError } from "../checkoutGuard.ts";
import { stopDaemon } from "../daemonDiscovery.ts";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = resolve(here, "../cli.ts");
const MCP_ENTRY = resolve(here, "../mcp-entry.ts");
const SERVER_ENTRY = resolve(here, "../index.ts");
const NO_INSTALLED_PORT_SETUP = resolve(here, "../../../../tests/setup/noInstalledPort.mts");

const tempDirs: string[] = [];
const cleanups: Array<() => unknown> = [];

function makeTempDir(prefix = "b4work-isolation-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const inherited = Object.entries(process.env).filter(
    ([key, value]) => value !== undefined && !key.startsWith("B4WORK_"),
  ) as Array<[string, string]>;
  return { ...Object.fromEntries(inherited), ...extra };
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.on("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      server.close(() => resolvePort(addr.port));
    });
  });
}

async function runNode(
  entry: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [entry, ...args], { env });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: Number(e.code ?? 1), stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Source checkout isolation from ~/.b4work and port 4310 (#190)", () => {
  it("blocks ~/.b4work and port 4310 in source checkouts, allows --installed, and leaves built releases untouched", () => {
    const home = makeTempDir("b4work-guard-home-");
    const usualDb = join(home, ".b4work", "state.sqlite");
    const nestedDb = join(home, ".b4work", "custom.sqlite");
    const devDb = join(home, "repo", ".b4work", "dev.sqlite");

    expect(() =>
      assertNotInstalledFromCheckout({ dbPath: usualDb, isSourceCheckout: true, home, env: {} }),
    ).toThrow(InstalledTargetBlockedError);
    expect(() =>
      assertNotInstalledFromCheckout({ dbPath: nestedDb, isSourceCheckout: true, home, env: {} }),
    ).toThrow(InstalledTargetBlockedError);
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: devDb,
        port: 4310,
        isSourceCheckout: true,
        home,
        env: {},
      }),
    ).toThrow(InstalledTargetBlockedError);
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: devDb,
        url: "http://localhost:4310",
        isSourceCheckout: true,
        home,
        env: {},
      }),
    ).toThrow(InstalledTargetBlockedError);
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: devDb,
        url: "http://[::1]:4310/api/health",
        isSourceCheckout: true,
        home,
        env: {},
      }),
    ).toThrow(InstalledTargetBlockedError);

    // Dev DB and non-4310 ports pass cleanly
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: devDb,
        port: 4311,
        url: "http://127.0.0.1:4311",
        isSourceCheckout: true,
        home,
        env: {},
      }),
    ).not.toThrow();

    // Explicit opt-in (--installed or B4WORK_ALLOW_INSTALLED=1) allows ~/.b4work and port 4310
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: usualDb,
        port: 4310,
        installed: true,
        isSourceCheckout: true,
        home,
        env: {},
      }),
    ).not.toThrow();
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: usualDb,
        port: 4310,
        isSourceCheckout: true,
        home,
        env: { B4WORK_ALLOW_INSTALLED: "1" },
      }),
    ).not.toThrow();

    // Built/installed releases work normally on ~/.b4work and port 4310 without --installed
    expect(() =>
      assertNotInstalledFromCheckout({
        dbPath: usualDb,
        port: 4310,
        url: "http://127.0.0.1:4310",
        isSourceCheckout: false,
        home,
        env: {},
      }),
    ).not.toThrow();
  });

  it("refuses CLI, MCP, and server invocations targeting ~/.b4work or port 4310 without --installed, and allows with --installed", async () => {
    const fakeHome = makeTempDir("b4work-checkout-home-");
    const usualDir = join(fakeHome, ".b4work");
    const usualDb = join(usualDir, "state.sqlite");
    const customDb = join(fakeHome, "dev.sqlite");
    const env = cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome });

    // 1. CLI defaulting to ~/.b4work refuses without touching ~/.b4work
    const cliDefault = await runNode(CLI_ENTRY, ["today"], env);
    expect(cliDefault.code).toBe(1);
    expect(cliDefault.stderr).toContain("source checkout");
    expect(cliDefault.stderr).toContain("--installed");
    expect(existsSync(usualDir)).toBe(false);

    // 2. CLI explicitly passing --db ~/.b4work/state.sqlite still refuses without --installed
    const cliUsualDb = await runNode(CLI_ENTRY, ["today", "--db", usualDb], env);
    expect(cliUsualDb.code).toBe(1);
    expect(cliUsualDb.stderr).toContain("source checkout");
    expect(existsSync(usualDir)).toBe(false);

    // 3. CLI targeting port 4310 via --port or B4WORK_URL refuses without --installed
    const cliPort4310 = await runNode(
      CLI_ENTRY,
      ["today", "--db", customDb, "--port", "4310"],
      env,
    );
    expect(cliPort4310.code).toBe(1);
    expect(cliPort4310.stderr).toContain("4310");

    const cliUrl4310 = await runNode(CLI_ENTRY, ["today"], {
      ...env,
      B4WORK_DB_PATH: customDb,
      B4WORK_URL: "http://127.0.0.1:4310",
    });
    expect(cliUrl4310.code).toBe(1);
    expect(cliUrl4310.stderr).toContain("4310");

    // 4. `cli.ts serve --db <customDb>` and `cli.ts restart --db <customDb>` refuse default port 4310 without --port / B4WORK_PORT or --installed
    const cliServeDefaultPort = await runNode(CLI_ENTRY, ["serve", "--db", customDb], env);
    expect(cliServeDefaultPort.code).toBe(1);
    expect(cliServeDefaultPort.stderr).toContain("4310");
    expect(existsSync(customDb)).toBe(false);

    const cliRestartDefaultPort = await runNode(CLI_ENTRY, ["restart", "--db", customDb], env);
    expect(cliRestartDefaultPort.code).toBe(1);
    expect(cliRestartDefaultPort.stderr).toContain("4310");
    expect(existsSync(customDb)).toBe(false);

    const cliRestartDefaultDb = await runNode(CLI_ENTRY, ["restart"], env);
    expect(cliRestartDefaultDb.code).toBe(1);
    expect(cliRestartDefaultDb.stderr).toContain("source checkout");
    expect(existsSync(usualDir)).toBe(false);

    // 5. Direct `mcp-entry.ts`, `cli.ts mcp`, and `index.ts` refuse ~/.b4work without creating token files
    const mcpDirect = await runNode(MCP_ENTRY, [], env);
    expect(mcpDirect.code).toBe(1);
    expect(mcpDirect.stderr).toContain("source checkout");
    expect(existsSync(usualDir)).toBe(false);

    const cliMcp = await runNode(CLI_ENTRY, ["mcp"], env);
    expect(cliMcp.code).toBe(1);
    expect(cliMcp.stderr).toContain("source checkout");
    expect(existsSync(usualDir)).toBe(false);

    const serverDirect = await runNode(SERVER_ENTRY, [], env);
    expect(serverDirect.code).toBe(1);
    expect(serverDirect.stderr).toContain("source checkout");
    expect(existsSync(usualDir)).toBe(false);

    // 6. With `--installed`, CLI works on temp HOME's ~/.b4work/state.sqlite (both direct --db and via live PID on ephemeral port)
    mkdirSync(usualDir, { recursive: true });
    const core = new B4WorkCore(usualDb);
    core.createItem({ title: "Installed data item" });
    core.close();

    // Direct SQLite with --db + --installed (never touches port 4310)
    const directAllowed = await runNode(
      CLI_ENTRY,
      ["search", "Installed data item", "--db", usualDb, "--installed", "--json"],
      env,
    );
    expect(directAllowed.code, directAllowed.stderr).toBe(0);
    expect(directAllowed.stdout).toContain("Installed data item");

    // Default ~/.b4work path with --installed (leading or trailing) connected to a test daemon on an ephemeral port
    const liveCore = new B4WorkCore(usualDb);
    const token = "installed-opt-in-token-0123456789";
    const app = createApp(liveCore, { authToken: token });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => server.once("listening", res));
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((res) => server.close(() => res()));
      liveCore.close();
    });
    writeFileSync(join(usualDir, "daemon.token"), `${token}\n`, { mode: 0o600 });
    writeFileSync(`${usualDb}.pid`, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port }));

    const trailingInstalled = await runNode(
      CLI_ENTRY,
      ["search", "Installed data item", "--installed", "--json"],
      env,
    );
    expect(trailingInstalled.code, trailingInstalled.stderr).toBe(0);
    expect(trailingInstalled.stdout).toContain("Installed data item");

    const leadingInstalled = await runNode(
      CLI_ENTRY,
      ["--installed", "search", "Installed data item", "--json"],
      env,
    );
    expect(leadingInstalled.code, leadingInstalled.stderr).toBe(0);
    expect(leadingInstalled.stdout).toContain("Installed data item");
  });

  it("propagates --installed to the spawned daemon on b4work restart", async () => {
    const fakeHome = makeTempDir("b4work-restart-installed-");
    const usualDb = join(fakeHome, ".b4work", "state.sqlite");
    const port = await getFreePort();
    const env = cleanEnv({
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      B4WORK_PORT: String(port),
      B4WORK_TOKEN: "",
      B4WORK_NO_DIALOGS: "1",
    });
    cleanups.push(() => stopDaemon(usualDb));

    // Without --installed, restarting against ~/.b4work is blocked even on a non-4310 port
    const blocked = await runNode(CLI_ENTRY, ["restart"], env);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain("source checkout");
    expect(existsSync(usualDb)).toBe(false);

    // With trailing or leading --installed, B4WORK_ALLOW_INSTALLED=1 is propagated to the spawned daemon
    const first = await runNode(CLI_ENTRY, ["restart", "--installed"], env);
    expect(first.code, first.stderr).toBe(0);
    expect(first.stdout).toBe(`B4Work is running at http://127.0.0.1:${port}\n`);
    const firstPid = (JSON.parse(readFileSync(`${usualDb}.pid`, "utf8")) as { pid: number }).pid;

    const second = await runNode(CLI_ENTRY, ["--installed", "restart"], env);
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout).toBe(`B4Work is running at http://127.0.0.1:${port}\n`);
    const secondPid = (JSON.parse(readFileSync(`${usualDb}.pid`, "utf8")) as { pid: number }).pid;
    expect(secondPid).not.toBe(firstPid);
  });

  it("refuses migrating an older DB in direct CLI/MCP commands, and migrates with a verified pre-upgrade backup when the server starts", async () => {
    const dir = makeTempDir("b4work-cli-mig-");
    const dbPath = join(dir, "legacy.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });
    const env = cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome });

    const seed = new B4WorkCore(dbPath);
    const { space } = seed.createSpace({ name: "Legacy", template: "project" });
    const item = seed.createItem({ spaceId: space.id, title: "Before upgrade" });
    seed.close();

    // Roll back core:14 (mirror_state) so the DB needs migration
    const raw = new DatabaseSync(dbPath);
    raw.exec("DROP TABLE IF EXISTS mirror_state;");
    raw.exec("DELETE FROM schema_migrations WHERE namespace = 'core' AND id = 14;");
    raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    raw.close();

    const hashBefore = sha256(dbPath);
    const expectedMsg = "This data is from an older B4Work. Start it once to bring it up to date.";

    // Direct CLI commands MUST refuse and leave DB untouched
    for (const cmd of [
      ["today", "--db", dbPath],
      ["add", "Should not migrate", "--db", dbPath],
      ["show", item.id.slice(0, 8), "--db", dbPath],
      ["space", "legacy", "--db", dbPath],
      ["export", "--db", dbPath],
      ["mcp", "--db", dbPath],
    ]) {
      const res = await runNode(CLI_ENTRY, cmd, env);
      expect(res.code, `cmd: ${cmd.join(" ")}`).toBe(1);
      expect(res.stderr, `cmd: ${cmd.join(" ")}`).toContain(expectedMsg);
    }

    // `doctor` inspects read-only without migrating
    const doctorRes = await runNode(CLI_ENTRY, ["doctor", "--db", dbPath], env);
    expect(doctorRes.code, doctorRes.stderr).toBe(0);

    expect(sha256(dbPath)).toBe(hashBefore);
    expect(listBackups(dbPath)).toEqual([]);

    // Starting the server (`b4work serve`) creates a verified pre-upgrade backup and migrates cleanly!
    const port = await getFreePort();
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, "serve", "--db", dbPath, "--port", String(port)],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let serverOut = "";
    child.stdout.on("data", (chunk) => {
      serverOut += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      serverOut += String(chunk);
    });
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((res) => child.once("exit", res));
        child.kill("SIGTERM");
        await exited;
      }
      await stopDaemon(dbPath);
    });

    const deadline = Date.now() + 15_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (existsSync(`${dbPath}.pid`)) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (r.status === 401 || r.ok) {
            ready = true;
            break;
          }
        } catch {
          // still starting
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(ready, serverOut).toBe(true);
    expect(serverOut).toContain("saved pre-upgrade backup: b4work-before-upgrade-");

    // Stop server and verify both the pre-upgrade backup AND post-upgrade CLI access!
    const exited = new Promise((res) => child.once("exit", res));
    child.kill("SIGTERM");
    await exited;

    const preUpgradeBackups = listBackups(dbPath).filter((b) =>
      b.filename.startsWith("b4work-before-upgrade-"),
    );
    expect(preUpgradeBackups).toHaveLength(1);
    const firstBackup = preUpgradeBackups[0];
    expect(firstBackup).toBeDefined();
    const backupFile = join(dir, "backups", firstBackup?.filename ?? "");
    expect(verifySqliteBackup(backupFile).ok).toBe(true);

    // Pre-upgrade backup still lacks core:14 (mirror_state)
    const verifyOld = new DatabaseSync(backupFile, { readOnly: true });
    try {
      expect(
        verifyOld
          .prepare("SELECT 1 FROM schema_migrations WHERE namespace = 'core' AND id = 14")
          .get(),
      ).toBeUndefined();
      expect(
        verifyOld
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mirror_state'")
          .get(),
      ).toBeUndefined();
    } finally {
      verifyOld.close();
    }

    // Now direct CLI commands work offline on the upgraded DB!
    const afterToday = await runNode(CLI_ENTRY, ["today", "--db", dbPath, "--json"], env);
    expect(afterToday.code, afterToday.stderr).toBe(0);
    const afterShow = await runNode(CLI_ENTRY, ["show", item.id.slice(0, 8), "--db", dbPath], env);
    expect(afterShow.code, afterShow.stderr).toBe(0);
    expect(afterShow.stdout).toContain("Before upgrade");
  });

  it("b4work mcp with a custom B4WORK_DB_PATH never contacts port 4310", async () => {
    const dir = makeTempDir("b4work-mcp-custom-");
    const dbPath = join(dir, "custom.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });

    const seed = new B4WorkCore(dbPath);
    seed.createItem({ title: "Custom MCP item" });
    seed.close();

    // Preload noInstalledPort.mts inside the MCP child process so any probe to :4310 throws immediately!
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", pathToFileURL(NO_INSTALLED_PORT_SETUP).href, MCP_ENTRY],
      env: cleanEnv({
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        B4WORK_DB_PATH: dbPath,
      }),
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const client = new Client({ name: "mcp-isolation-test", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());

    const res = await client.callTool({ name: "b4work_list_items", arguments: {} });
    expect(JSON.stringify(res.content)).toContain("Custom MCP item");
    expect(stderr).toContain("using direct SQLite");
    expect(stderr).not.toContain("4310");
  });

  it("B4WORK_DB_PATH (as set by pnpm b4work) connects to its own .pid daemon when running and falls back to SQLite when stopped without probing 4310", async () => {
    const dir = makeTempDir("b4work-dev-pid-");
    const dbPath = join(dir, "dev.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });

    const token = "dev-pid-token-0123456789abcdef";
    writeFileSync(join(dir, "daemon.token"), `${token}\n`, { mode: 0o600 });
    const liveCore = new B4WorkCore(dbPath);
    const app = createApp(liveCore, { authToken: token });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => server.once("listening", res));
    const port = (server.address() as net.AddressInfo).port;
    writeFileSync(`${dbPath}.pid`, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port }));

    const env = cleanEnv({
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      B4WORK_DB_PATH: dbPath,
    });

    try {
      const liveRes = await runNode(CLI_ENTRY, ["add", "Added via dev daemon", "--json"], env);
      expect(liveRes.code, liveRes.stderr).toBe(0);
      expect(JSON.parse(liveRes.stdout)).toMatchObject({ source: "http" });
    } finally {
      rmSync(`${dbPath}.pid`, { force: true });
      await new Promise<void>((res) => server.close(() => res()));
      liveCore.close();
    }

    // Once the dev daemon stops, the same command falls back cleanly to SQLite without touching port 4310
    const offlineRes = await runNode(CLI_ENTRY, ["today", "--json"], env);
    expect(offlineRes.code, offlineRes.stderr).toBe(0);
    expect(JSON.parse(offlineRes.stdout)).toMatchObject({ source: "sqlite" });
  });

  it("explicit --db ignores ambient B4WORK_URL, B4WORK_HOST, and B4WORK_PORT unless --host/--port is also passed", async () => {
    const dir = makeTempDir("b4work-explicit-db-");
    const daemonDb = join(dir, "daemon.sqlite");
    const targetDb = join(dir, "target.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });

    const targetSeed = new B4WorkCore(targetDb);
    targetSeed.createItem({ title: "Target DB marker" });
    targetSeed.close();

    const token = "ambient-override-token-0123456789";
    writeFileSync(join(dir, "daemon.token"), `${token}\n`, { mode: 0o600 });
    const daemonCore = new B4WorkCore(daemonDb);
    daemonCore.createItem({ title: "Ambient daemon marker" });
    const app = createApp(daemonCore, { authToken: token });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => server.once("listening", res));
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((res) => server.close(() => res()));
      daemonCore.close();
    });

    const ambientEnv = cleanEnv({
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      B4WORK_URL: `http://127.0.0.1:${port}`,
      B4WORK_HOST: "127.0.0.1",
      B4WORK_PORT: String(port),
      B4WORK_TOKEN: token,
    });

    // 1. Reads and writes with explicit `--db targetDb` ignore ambient B4WORK_URL/HOST/PORT!
    const addRes = await runNode(
      CLI_ENTRY,
      ["add", "Written only to target DB", "--db", targetDb, "--json"],
      ambientEnv,
    );
    expect(addRes.code, addRes.stderr).toBe(0);
    expect(JSON.parse(addRes.stdout)).toMatchObject({ source: "sqlite" });

    const searchTarget = await runNode(
      CLI_ENTRY,
      ["search", "marker", "--db", targetDb, "--json"],
      ambientEnv,
    );
    expect(searchTarget.code, searchTarget.stderr).toBe(0);
    expect(searchTarget.stdout).toContain("Target DB marker");
    expect(searchTarget.stdout).not.toContain("Ambient daemon marker");

    // Ambient daemon DB was NOT touched!
    expect(daemonCore.listItems().some((i) => i.title === "Written only to target DB")).toBe(false);

    // Target DB received the item!
    const verifyTarget = new B4WorkCore(targetDb);
    try {
      expect(verifyTarget.listItems().some((i) => i.title === "Written only to target DB")).toBe(
        true,
      );
    } finally {
      verifyTarget.close();
    }

    // 2. Passing explicit `--port` alongside `--db` still connects to that explicit daemon
    const explicitPortSearch = await runNode(
      CLI_ENTRY,
      ["search", "marker", "--db", targetDb, "--port", String(port), "--json"],
      ambientEnv,
    );
    expect(explicitPortSearch.code, explicitPortSearch.stderr).toBe(0);
    expect(explicitPortSearch.stdout).toContain("Ambient daemon marker");
  });

  it("unit test port 4310 guard fails immediately on fetch, http.get, net.connect, and net.listen", async () => {
    expect(() => fetch("http://127.0.0.1:4310/api/health")).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );
    expect(() => fetch("http://localhost:4310/api/health")).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );
    expect(() => fetch(new Request("http://[::1]:4310/api/health"))).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );
    expect(() => http.get("http://127.0.0.1:4310/api/health")).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );
    expect(() => net.connect({ port: 4310, host: "127.0.0.1" })).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );
    expect(() => net.connect(4310, "localhost")).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );
    expect(() => net.createServer().listen(4310, "127.0.0.1")).toThrow(
      /Port 4310 belongs to the installed B4Work app/,
    );

    // Ephemeral loopback ports still work normally
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
    cleanups.push(() => new Promise<void>((res) => server.close(() => res())));
    const port = (server.address() as net.AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/`);
    expect(await response.text()).toBe("ok");
  });
});
