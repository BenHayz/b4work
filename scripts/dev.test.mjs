import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEV_DAEMON_PORT,
  DEFAULT_DEV_WEB_PORT,
  INSTALLED_DAEMON_PORT,
  pickFreePort,
  resolveDevPorts,
  wireChildLifecycle,
} from "./dev.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

describe("multi-worktree pnpm dev launcher (scripts/dev.mjs)", () => {
  it("wires package.json dev script to scripts/dev.mjs and enables pnpm shellEmulator", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts.dev).toBe("node scripts/dev.mjs");

    const workspace = readFileSync(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
    expect(workspace).toMatch(/^shellEmulator:\s*true$/m);
  });

  it("uses 4311 and 5173 when both default dev ports are free", async () => {
    const result = await resolveDevPorts({
      env: {},
      isFree: async () => true,
    });
    expect(result).toEqual({
      daemonPort: DEFAULT_DEV_DAEMON_PORT,
      webPort: DEFAULT_DEV_WEB_PORT,
      usedFallbackDaemonPort: false,
      usedFallbackWebPort: false,
    });
  });

  it("picks free fallback ports when another worktree already holds 4311 and 5173", async () => {
    const busy = new Set([DEFAULT_DEV_DAEMON_PORT, DEFAULT_DEV_WEB_PORT]);
    const result = await resolveDevPorts({
      env: {},
      isFree: async (port) => !busy.has(port),
    });
    expect(result).toEqual({
      daemonPort: 4312,
      webPort: 5174,
      usedFallbackDaemonPort: true,
      usedFallbackWebPort: true,
    });
  });

  it("never assigns the installed app port (4310) or identical ports to daemon and web", async () => {
    const picked = await pickFreePort({
      preferred: INSTALLED_DAEMON_PORT,
      isFree: async () => true,
    });
    expect(picked.port).toBe(4311);

    const sameRequested = await resolveDevPorts({
      env: { B4WORK_PORT: "5173" },
      isFree: async () => true,
    });
    expect(sameRequested.daemonPort).toBe(5173);
    expect(sameRequested.webPort).toBe(5174);
  });

  it("respects explicit B4WORK_PORT and B4WORK_WEB_PORT overrides and rejects invalid values", async () => {
    const explicit = await resolveDevPorts({
      env: { B4WORK_PORT: "4455", B4WORK_WEB_PORT: "5255" },
      isFree: async () => false,
    });
    expect(explicit).toEqual({
      daemonPort: 4455,
      webPort: 5255,
      usedFallbackDaemonPort: false,
      usedFallbackWebPort: false,
    });

    await expect(resolveDevPorts({ env: { B4WORK_PORT: "not-a-port" } })).rejects.toThrow(
      /Invalid B4WORK_PORT/,
    );
    await expect(resolveDevPorts({ env: { B4WORK_WEB_PORT: "70000" } })).rejects.toThrow(
      /Invalid B4WORK_WEB_PORT/,
    );
  });

  it("removes signal listeners before re-raising child exit signals and skips already-exited children", () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      exitCode: null,
      signalCode: null,
      killedWith: [],
      kill(sig) {
        this.killedWith.push(sig);
      },
    });
    const fakeProc = Object.assign(new EventEmitter(), {
      pid: 4242,
      killed: [],
      exitedWith: [],
      kill(pid, sig) {
        this.killed.push([pid, sig]);
      },
      exit(code) {
        this.exitedWith.push(code);
      },
    });

    wireChildLifecycle(fakeChild, fakeProc);

    // Live child receives forwarded SIGTERM
    fakeProc.emit("SIGTERM");
    expect(fakeChild.killedWith).toEqual(["SIGTERM"]);

    // Already-signal-exited child (exitCode === null, signalCode === "SIGTERM") is NOT signaled again
    fakeChild.signalCode = "SIGTERM";
    fakeProc.emit("SIGTERM");
    expect(fakeChild.killedWith).toEqual(["SIGTERM"]);

    // When child emits exit with signal, SIGTERM listeners are removed BEFORE proc.kill(pid, signal)
    fakeChild.emit("exit", null, "SIGTERM");
    expect(fakeProc.listenerCount("SIGTERM")).toBe(0);
    expect(fakeProc.listenerCount("SIGINT")).toBe(0);
    expect(fakeProc.killed).toEqual([[4242, "SIGTERM"]]);
    expect(fakeProc.exitedWith).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "terminates with SIGTERM (not exit 0) when a real child exits on SIGTERM",
    async () => {
      const devUrl = pathToFileURL(join(REPO_ROOT, "scripts", "dev.mjs")).href;
      const script = [
        `import { spawn } from "node:child_process";`,
        `import { wireChildLifecycle } from ${JSON.stringify(devUrl)};`,
        `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `wireChildLifecycle(child);`,
        `process.stdout.write("READY\\n");`,
      ].join("\n");

      const parent = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      await new Promise((resolveReady, rejectReady) => {
        parent.once("error", rejectReady);
        parent.stdout.on("data", (chunk) => {
          if (String(chunk).includes("READY")) resolveReady();
        });
      });

      parent.kill("SIGTERM");
      const result = await new Promise((resolveExit) => {
        parent.once("exit", (code, signal) => resolveExit({ code, signal }));
      });
      expect(result).toEqual({ code: null, signal: "SIGTERM" });
    },
  );
});
