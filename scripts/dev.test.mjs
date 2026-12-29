import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DEV_DAEMON_PORT,
  DEFAULT_DEV_WEB_PORT,
  INSTALLED_DAEMON_PORT,
  pickFreePort,
  resolveDevPorts,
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
});
