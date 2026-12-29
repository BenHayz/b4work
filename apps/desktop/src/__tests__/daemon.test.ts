import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutOf } from "../../../server/src/paths.ts";
import { startDaemon } from "../daemon.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "b4work-desktop-daemon-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

function writeScript(filePath: string, body: string): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, body, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("desktop daemon startup reliability", () => {
  it("aborts the login-wait loop immediately when AbortSignal fires on quit", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "data", "state.sqlite");
    const resourcesPath = join(root, "resources");
    const findDaemon = vi.fn(async () => null);
    const abort = new AbortController();

    const startedAt = Date.now();
    const promise = startDaemon({
      dbPath,
      usualDbPath: dbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: true,
      signal: abort.signal,
      findDaemon,
      resolvePath: async () => process.env.PATH ?? "",
      loginPollIntervalMs: 5_000,
      loginMaxPolls: 60,
    });

    await waitUntil(() => findDaemon.mock.calls.length === 1);
    abort.abort();

    await expect(promise).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(findDaemon).toHaveBeenCalledTimes(1);
  });

  it("terminates an active child process cleanly when quitting mid-install without falling through to start", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "data", "state.sqlite");
    const resourcesPath = join(root, "resources");
    const pidFile = join(root, "child.pid");
    const callLog = join(root, "calls.log");

    // Pre-existing older installed version so catch block would fall through unless abort is respected
    const layout = layoutOf(dbPath);
    mkdirSync(layout.appDir, { recursive: true });
    writeFileSync(join(layout.appDir, "package.json"), JSON.stringify({ version: "1.7.0" }));

    writeScript(
      join(resourcesPath, "b4work/b4work.mjs"),
      `import { appendFileSync, writeFileSync } from "node:fs";
       appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
       writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
       setInterval(() => {}, 1000);`,
    );

    const abort = new AbortController();
    const promise = startDaemon({
      dbPath,
      usualDbPath: dbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: false,
      signal: abort.signal,
      findDaemon: async () => null,
      resolvePath: async () => process.env.PATH ?? "",
      killGraceMs: 200,
    });

    await waitUntil(() => existsSync(pidFile));
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);
    expect(isProcessAlive(childPid)).toBe(true);

    abort.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    await waitUntil(() => !isProcessAlive(childPid));

    // Must NOT have invoked "start" after aborting "install"
    const calls = readFileSync(callLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toEqual([["install", "--no-open"]]);
  });

  it("kills a hung child process once the bounded timeout expires", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "trial", "state.sqlite");
    const usualDbPath = join(root, "usual", "state.sqlite");
    const resourcesPath = join(root, "resources");
    const pidFile = join(root, "hung.pid");

    writeScript(
      join(resourcesPath, "b4work/b4work.mjs"),
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
       setInterval(() => {}, 1000);`,
    );

    const promise = startDaemon({
      dbPath,
      usualDbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: false,
      findDaemon: async () => null,
      resolvePath: async () => process.env.PATH ?? "",
      timeoutMs: 200,
      killGraceMs: 100,
    });

    await expect(promise).rejects.toThrow(/did not finish within/i);
    if (existsSync(pidFile)) {
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      await waitUntil(() => !isProcessAlive(childPid));
    }
  });

  it("invokes the newer installed command for start instead of the stale bundled script (and falls back when missing)", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "data", "state.sqlite");
    const resourcesPath = join(root, "resources");
    const logFile = join(root, "invocations.log");
    const layout = layoutOf(dbPath);
    mkdirSync(layout.appDir, { recursive: true });
    writeFileSync(join(layout.appDir, "package.json"), JSON.stringify({ version: "1.9.0" }));

    writeScript(
      layout.command,
      `import { appendFileSync } from "node:fs";
       appendFileSync(${JSON.stringify(logFile)}, "installed:" + process.argv.slice(2).join(",") + "\\n");`,
    );
    writeScript(
      join(resourcesPath, "b4work/b4work.mjs"),
      `import { appendFileSync } from "node:fs";
       appendFileSync(${JSON.stringify(logFile)}, "bundled:" + process.argv.slice(2).join(",") + "\\n");`,
    );

    let probeCount = 0;
    const findDaemon = vi.fn(async () => {
      probeCount += 1;
      return probeCount === 1
        ? null
        : { pid: process.pid, port: 4399, url: "http://127.0.0.1:4399" };
    });

    const result = await startDaemon({
      dbPath,
      usualDbPath: dbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: false,
      findDaemon,
      resolvePath: async () => process.env.PATH ?? "",
    });
    expect(result).toEqual({ url: "http://127.0.0.1:4399", problem: undefined });
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(["installed:start"]);

    // When installed command file is missing, falls back cleanly to bundled script
    rmSync(layout.command);
    probeCount = 0;
    const fallbackResult = await startDaemon({
      dbPath,
      usualDbPath: dbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: false,
      findDaemon,
      resolvePath: async () => process.env.PATH ?? "",
    });
    expect(fallbackResult).toEqual({ url: "http://127.0.0.1:4399", problem: undefined });
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      "installed:start",
      "bundled:start",
    ]);
  });

  it("re-probes findOwnDaemon after a failed install before deciding whether to run start", async () => {
    const root = makeTempDir();
    const dbPath = join(root, "data", "state.sqlite");
    const resourcesPath = join(root, "resources");
    const logFile = join(root, "reprobe.log");
    const layout = layoutOf(dbPath);
    mkdirSync(layout.appDir, { recursive: true });
    writeFileSync(join(layout.appDir, "package.json"), JSON.stringify({ version: "1.7.0" }));

    // Bundled script fails on "install"
    writeScript(
      join(resourcesPath, "b4work/b4work.mjs"),
      `import { appendFileSync } from "node:fs";
       appendFileSync(${JSON.stringify(logFile)}, "bundled:" + process.argv.slice(2).join(",") + "\\n");
       if (process.argv[2] === "install") {
         process.stderr.write("Error: Upgrade failed\\n");
         process.exit(1);
       }`,
    );
    // Installed 1.7.0 script succeeds on "start"
    writeScript(
      layout.command,
      `import { appendFileSync } from "node:fs";
       appendFileSync(${JSON.stringify(logFile)}, "installed:" + process.argv.slice(2).join(",") + "\\n");`,
    );

    // Case A: daemon WAS running before install, install stopped it and failed -> re-probe sees null,
    // so startDaemon runs "start" to bring the previous version back up!
    const probesA = [
      { pid: process.pid, port: 4398, url: "http://127.0.0.1:4398" }, // before install
      null, // re-probe in catch block sees install stopped the daemon!
      { pid: process.pid, port: 4398, url: "http://127.0.0.1:4398" }, // after start
    ];
    const findDaemonA = vi.fn(async () => probesA.shift() ?? null);
    const resA = await startDaemon({
      dbPath,
      usualDbPath: dbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: false,
      findDaemon: findDaemonA,
      resolvePath: async () => process.env.PATH ?? "",
    });
    expect(resA).toEqual({ url: "http://127.0.0.1:4398", problem: "Upgrade failed" });
    expect(findDaemonA).toHaveBeenCalledTimes(3);
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      "bundled:install,--no-open",
      "installed:start",
    ]);

    // Case B: daemon was NOT running before install, install started it before failing -> re-probe
    // finds the live daemon and skips redundant "start"!
    writeFileSync(logFile, "");
    const probesB = [
      null, // before install
      { pid: process.pid, port: 4397, url: "http://127.0.0.1:4397" }, // re-probe in catch finds live daemon
    ];
    const findDaemonB = vi.fn(async () => probesB.shift() ?? null);
    const resB = await startDaemon({
      dbPath,
      usualDbPath: dbPath,
      resourcesPath,
      nodePath: process.execPath,
      version: "1.8.0",
      isLogin: false,
      findDaemon: findDaemonB,
      resolvePath: async () => process.env.PATH ?? "",
    });
    expect(resB).toEqual({ url: "http://127.0.0.1:4397", problem: "Upgrade failed" });
    expect(findDaemonB).toHaveBeenCalledTimes(2);
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(["bundled:install,--no-open"]);
  });
});
