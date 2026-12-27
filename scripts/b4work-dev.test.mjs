import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../packages/core/src/index.ts";
import {
  inspectDevArgs,
  isMetadataInvocation,
  resolveDevCliEnv,
  runDevCli,
} from "./b4work-dev.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DEV_SCRIPT = join(import.meta.dirname, "b4work-dev.mjs");
const tempDirs = [];

function makeTempDir(prefix = "b4work-dev-cli-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cleanEnv(extra = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("B4WORK_")),
  );
  return { ...base, ...extra };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pnpm b4work dev wrapper (scripts/b4work-dev.mjs)", () => {
  it("wires package.json b4work script to scripts/b4work-dev.mjs", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts.b4work).toBe("node scripts/b4work-dev.mjs");
  });

  it("refuses to create a stray DB and tells the user to run pnpm dev when .b4work/dev.sqlite is missing", () => {
    const rootDir = makeTempDir("b4work-dev-root-");
    const fakeHome = makeTempDir("b4work-dev-home-");
    const errors = [];

    const code = runDevCli(["today"], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
      stderr: (msg) => errors.push(msg),
    });

    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("pnpm dev");
    expect(errors.join("\n")).toContain(join(rootDir, ".b4work", "dev.sqlite"));
    expect(existsSync(join(rootDir, ".b4work", "dev.sqlite"))).toBe(false);
    expect(existsSync(join(fakeHome, ".b4work"))).toBe(false);
  });

  it("allows help and version commands even when .b4work/dev.sqlite does not exist yet", () => {
    expect(isMetadataInvocation([])).toBe(true);
    expect(isMetadataInvocation(["help"])).toBe(true);
    expect(isMetadataInvocation(["today", "--help"])).toBe(true);
    expect(isMetadataInvocation(["-v"])).toBe(true);
    expect(isMetadataInvocation(["add", "--", "--help"])).toBe(false);

    const fakeHome = makeTempDir("b4work-dev-meta-home-");
    const versionOut = execFileSync(process.execPath, [DEV_SCRIPT, "--version"], {
      encoding: "utf8",
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(versionOut.trim()).toMatch(/^b4work \d+\.\d+\.\d+/);

    const helpOut = execFileSync(process.execPath, [DEV_SCRIPT, "help"], {
      encoding: "utf8",
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(helpOut).toContain("--installed");
  });

  it("targets .b4work/dev.sqlite when it exists and never touches ~/.b4work", () => {
    const rootDir = makeTempDir("b4work-dev-existing-");
    const fakeHome = makeTempDir("b4work-dev-home-");
    const devDbPath = join(rootDir, ".b4work", "dev.sqlite");

    const core = new B4WorkCore(devDbPath);
    core.createItem({ title: "Dev checkout task", scheduledFor: "2026-12-22" });
    core.close();

    const envRes = resolveDevCliEnv(["today"], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(envRes.ok).toBe(true);
    expect(envRes.env.B4WORK_DB_PATH).toBe(devDbPath);
    expect(envRes.env.B4WORK_PORT).toBeUndefined();

    // `serve` and `start` default to dev port 4311 instead of installed port 4310
    const serveRes = resolveDevCliEnv(["serve"], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(serveRes.ok).toBe(true);
    expect(serveRes.env.B4WORK_DB_PATH).toBe(devDbPath);
    expect(serveRes.env.B4WORK_PORT).toBe("4311");

    const explicitPortServe = resolveDevCliEnv(["serve", "--port", "4555"], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(explicitPortServe.ok).toBe(true);
    expect(explicitPortServe.env.B4WORK_PORT).toBeUndefined();

    // Run real CLI through runDevCli against the temp root's .b4work/dev.sqlite
    const out = execFileSync(
      process.execPath,
      [join(REPO_ROOT, "apps/server/src/cli.ts"), "search", "Dev checkout task", "--json"],
      {
        encoding: "utf8",
        env: envRes.env,
      },
    );
    expect(out).toContain("Dev checkout task");
    expect(existsSync(join(fakeHome, ".b4work"))).toBe(false);
  });

  it("respects explicit --db, B4WORK_DB_PATH, and --installed overrides, and ignores flags after --", () => {
    const rootDir = makeTempDir("b4work-dev-override-");
    const fakeHome = makeTempDir("b4work-dev-override-home-");
    const customDb = join(rootDir, "custom.sqlite");

    // --db bypasses the missing .b4work/dev.sqlite check
    const withDb = resolveDevCliEnv(["today", "--db", customDb], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(withDb.ok).toBe(true);
    expect(withDb.env.B4WORK_DB_PATH).toBeUndefined();

    // B4WORK_DB_PATH bypasses the missing .b4work/dev.sqlite check
    const withEnvDb = resolveDevCliEnv(["today"], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_DB_PATH: customDb }),
    });
    expect(withEnvDb.ok).toBe(true);
    expect(withEnvDb.env.B4WORK_DB_PATH).toBe(customDb);

    // --installed bypasses .b4work/dev.sqlite so cli.ts can target ~/.b4work on purpose
    const withInstalled = resolveDevCliEnv(["today", "--installed"], {
      rootDir,
      env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
    });
    expect(withInstalled.ok).toBe(true);
    expect(withInstalled.env.B4WORK_DB_PATH).toBeUndefined();

    // Flags after `--` are literal text, not overrides
    expect(inspectDevArgs(["add", "--", "--installed", "--db=/tmp/x"])).toEqual({
      command: "add",
      hasInstalled: false,
      hasDbFlag: false,
      hasPortFlag: false,
    });

    // End-to-end subprocess check with explicit --db (works even if repo has no .b4work/dev.sqlite)
    mkdirSync(join(fakeHome, ".b4work"), { recursive: true });
    const core = new B4WorkCore(customDb);
    core.createItem({ title: "Explicit DB item" });
    core.close();

    const out = execFileSync(
      process.execPath,
      [DEV_SCRIPT, "search", "Explicit DB item", "--db", customDb, "--json"],
      {
        encoding: "utf8",
        env: cleanEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
      },
    );
    expect(out).toContain("Explicit DB item");
  });
});
