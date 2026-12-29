import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { B4WorkCore, createSqliteBackup } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { resolveCliConnection } from "../cliApi.ts";
import { createEmailWatcher } from "../emailWatcher.ts";
import { createT3Work } from "../t3Work.ts";
import { createFakeT3, MODEL } from "./t3InMemory.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");

const tempDirs: string[] = [];
const cleanups: Array<() => unknown> = [];

function makeTempDir(prefix = "b4work-reliability-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const inherited = Object.entries(process.env).filter(
    ([key, value]) => value !== undefined && !key.startsWith("B4WORK_"),
  ) as Array<[string, string]>;
  return { ...Object.fromEntries(inherited), ...extra };
}

async function runCli(
  args: string[],
  options: { env?: Record<string, string>; cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
      env: cleanEnv(options.env),
      cwd: options.cwd,
    });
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
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Daemon & CLI reliability and isolation regressions", () => {
  it("brackets bare IPv6 --host across CLI commands and backup restore live-daemon guard", async () => {
    const dir = makeTempDir("b4work-ipv6-");
    const dbPath = join(dir, "state.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });

    const token = "ipv6-test-daemon-token-0123456789";
    writeFileSync(join(dir, "daemon.token"), `${token}\n`, { mode: 0o600 });

    const core = new B4WorkCore(dbPath);
    core.createItem({ title: "Before IPv6 backup" });
    const snap = createSqliteBackup(core);

    const app = createApp(core, { authToken: token });
    let server: ReturnType<typeof serve>;
    try {
      server = serve({ fetch: app.fetch, hostname: "::1", port: 0 });
      await new Promise<void>((res, rej) => {
        server.once("listening", res);
        server.once("error", rej);
      });
    } catch {
      core.close();
      return; // Host lacks IPv6 loopback
    }
    const port = (server.address() as net.AddressInfo).port;
    cleanups.push(async () => {
      await new Promise<void>((res) => server.close(() => res()));
      core.close();
    });

    const env = { HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_TOKEN: token };

    // 1. CLI `add` and `status --json` work with unbracketed `--host ::1`
    const addRes = await runCli(
      ["add", "Added over IPv6", "--db", dbPath, "--host", "::1", "--port", String(port), "--json"],
      { env },
    );
    expect(addRes.code, addRes.stderr).toBe(0);
    expect(JSON.parse(addRes.stdout)).toMatchObject({ source: "http" });
    expect(core.listItems().some((i) => i.title === "Added over IPv6")).toBe(true);

    const statusRes = await runCli(
      ["status", "--json", "--db", dbPath, "--host", "::1", "--port", String(port)],
      { env },
    );
    expect(statusRes.code, statusRes.stderr).toBe(0);
    expect(JSON.parse(statusRes.stdout)).toMatchObject({
      online: true,
      baseUrl: `http://[::1]:${port}`,
    });

    // 2. `backup restore --host ::1 --port <port>` MUST probe `http://[::1]:<port>/api/health`
    // and refuse restoring over a live daemon instead of silently catching Invalid URL!
    const restoreBlocked = await runCli(
      ["backup", "restore", snap.filename, "--db", dbPath, "--host", "::1", "--port", String(port)],
      { env: { HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_TOKEN: "wrong-token-0000000000" } },
    );
    expect(restoreBlocked.code).toBe(1);
    expect(restoreBlocked.stderr).toContain(`http://[::1]:${port}`);
    expect(restoreBlocked.stderr).toContain("HTTP 401");

    // 3. PID file with unbracketed IPv6 host also prints bracketed URL when refusing restore
    writeFileSync(`${dbPath}.pid`, JSON.stringify({ pid: process.pid, host: "::1", port }), {
      mode: 0o600,
    });
    const pidBlocked = await runCli(["backup", "restore", snap.filename, "--db", dbPath], {
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    expect(pidBlocked.code).toBe(1);
    expect(pidBlocked.stderr).toContain(`http://[::1]:${port}`);
  });

  it("writes `b4work export --out` atomically with 0600 permissions, creates parent dirs, and refuses symlinks", async () => {
    const dir = makeTempDir("b4work-export-safe-");
    const dbPath = join(dir, "state.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });

    const seed = new B4WorkCore(dbPath);
    seed.createItem({ title: "Private export note" });
    seed.close();

    const env = { HOME: fakeHome, USERPROFILE: fakeHome };

    // 1. Creates nested parent directory and writes dump with 0600 permissions
    const nestedOut = join(dir, "nested", "exports", "dump.json");
    const okRes = await runCli(["export", "--format", "json", "--out", nestedOut, "--db", dbPath], {
      env,
    });
    expect(okRes.code, okRes.stderr).toBe(0);
    expect(existsSync(nestedOut)).toBe(true);
    expect(readFileSync(nestedOut, "utf8")).toContain("Private export note");
    if (process.platform !== "win32") {
      expect(statSync(nestedOut).mode & 0o777).toBe(0o600);
    }

    // 2. Refuses overwriting an existing symbolic link (target stays untouched)
    if (process.platform !== "win32") {
      const target = join(dir, "target.txt");
      const link = join(dir, "export-link.json");
      writeFileSync(target, "untouched-secret", "utf8");
      symlinkSync(target, link);

      const symRes = await runCli(["export", "--out", link, "--db", dbPath], { env });
      expect(symRes.code).toBe(1);
      expect(symRes.stderr).toMatch(/symbolic link/i);
      expect(readFileSync(target, "utf8")).toBe("untouched-secret");
    }

    // 3. Refuses overwriting a directory
    const outDir = join(dir, "existing-dir");
    mkdirSync(outDir, { recursive: true });
    const dirRes = await runCli(["export", "--out", outDir, "--db", dbPath], { env });
    expect(dirRes.code).toBe(1);
    expect(dirRes.stderr).toMatch(/directory/i);
  });

  it("routes backup create, export, import, and mirror through a running daemon and refuses auto-creating empty DBs offline", async () => {
    const dir = makeTempDir("b4work-cli-http-routing-");
    const dbDir = join(dir, "data");
    const workCwd = join(dir, "cwd");
    const fakeHome = join(dir, "home");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(workCwd, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    const dbPath = join(dbDir, "state.sqlite");

    // 1. Offline: `backup` and `export` MUST refuse without auto-creating an empty DB (even via B4WORK_DB_PATH)
    const missingDb = join(dir, "missing-offline.sqlite");
    const offlineEnv = { HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_DB_PATH: missingDb };
    const bkMissing = await runCli(["backup"], { env: offlineEnv });
    expect(bkMissing.code).toBe(1);
    expect(bkMissing.stderr).toMatch(/Database not found/i);
    expect(existsSync(missingDb)).toBe(false);

    const expMissing = await runCli(["export"], { env: offlineEnv });
    expect(expMissing.code).toBe(1);
    expect(expMissing.stderr).toMatch(/Database file not found/i);
    expect(existsSync(missingDb)).toBe(false);

    // 2. Start a live daemon serving `dbPath` with `.pid` and `daemon.token`
    const token = "cli-route-daemon-token-0123456789";
    writeFileSync(join(dbDir, "daemon.token"), `${token}\n`, { mode: 0o600 });
    const core = new B4WorkCore(dbPath);
    const { space } = core.createSpace({ name: "Workshop", template: "project" });
    const page = core.createPage({
      spaceId: space.id,
      title: "Daemon Page",
      contentMd: "Live content",
    });
    const liveEvents: string[] = [];
    core.onEvent((ev) => liveEvents.push(ev.action));

    const hitPaths: string[] = [];
    const app = createApp(core, { authToken: token, backupHomeDir: fakeHome });
    const server = serve({
      fetch: (req) => {
        hitPaths.push(`${req.method} ${new URL(req.url).pathname}`);
        return app.fetch(req);
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise<void>((res) => server.once("listening", res));
    const port = (server.address() as net.AddressInfo).port;
    writeFileSync(`${dbPath}.pid`, JSON.stringify({ pid: process.pid, host: "127.0.0.1", port }), {
      mode: 0o600,
    });
    cleanups.push(async () => {
      rmSync(`${dbPath}.pid`, { force: true });
      await new Promise<void>((res) => server.close(() => res()));
      core.close();
    });

    const liveEnv = { HOME: fakeHome, USERPROFILE: fakeHome, B4WORK_DB_PATH: dbPath };

    // 2a. `b4work backup create` routes through POST /api/backups
    const bkRes = await runCli(["backup", "create", "--json"], { env: liveEnv });
    expect(bkRes.code, bkRes.stderr).toBe(0);
    expect(JSON.parse(bkRes.stdout).backup.filename).toMatch(/^b4work-.*\.sqlite$/);
    expect(hitPaths).toContain("POST /api/backups");

    // 2b. `b4work export` (json & markdown) routes through GET /api/export
    const expJsonRes = await runCli(["export", "--format", "json"], { env: liveEnv });
    expect(expJsonRes.code, expJsonRes.stderr).toBe(0);
    expect(expJsonRes.stdout).toContain("Daemon Page");
    expect(hitPaths).toContain("GET /api/export");

    const expMdRes = await runCli(["export", "--format", "markdown"], { env: liveEnv });
    expect(expMdRes.code, expMdRes.stderr).toBe(0);
    expect(expMdRes.stdout).toContain("Daemon Page");

    // 2c. `b4work import` (dry-run & commit) routes through /api/import/preview & /api/import/commit
    const csvPath = join(dir, "live.csv");
    writeFileSync(csvPath, "Title,Priority\nImported Through Daemon,high\n", "utf8");

    const dryImp = await runCli(["import", csvPath, "--space", "Workshop", "--dry-run"], {
      env: liveEnv,
    });
    expect(dryImp.code, dryImp.stderr).toBe(0);
    expect(dryImp.stdout).toContain("Dry run (generic_csv)");
    expect(hitPaths).toContain("GET /api/spaces");
    expect(hitPaths).toContain("POST /api/import/preview");

    const commitImp = await runCli(["import", csvPath, "--space", "Workshop"], { env: liveEnv });
    expect(commitImp.code, commitImp.stderr).toBe(0);
    expect(commitImp.stdout).toContain("Imported (generic_csv");
    expect(hitPaths).toContain("POST /api/import/commit");
    expect(liveEvents).toContain("item.created");
    expect(core.listItems().some((i) => i.title === "Imported Through Daemon")).toBe(true);

    // 2d. `b4work mirror export` & `mirror import` route through /api/mirror/* and resolve relative dirs from CLI cwd
    const mirExp = await runCli(["mirror", "export", "notes"], { env: liveEnv, cwd: workCwd });
    expect(mirExp.code, mirExp.stderr).toBe(0);
    expect(hitPaths).toContain("POST /api/mirror/export");
    const mirroredPage = join(
      workCwd,
      "notes",
      "Spaces",
      "workshop",
      "Pages",
      `daemon-page-${page.id.slice(0, 8)}.md`,
    );
    expect(existsSync(mirroredPage)).toBe(true);

    writeFileSync(
      mirroredPage,
      `${readFileSync(mirroredPage, "utf8")}\nEdited via daemon mirror import.\n`,
      "utf8",
    );
    const mirImp = await runCli(["mirror", "import", "notes"], { env: liveEnv, cwd: workCwd });
    expect(mirImp.code, mirImp.stderr).toBe(0);
    expect(hitPaths).toContain("POST /api/mirror/import");
    expect(core.getPage(page.id)?.contentMd).toContain("Edited via daemon mirror import.");

    // 2e. Mismatched token fails closed on all 4 commands instead of silently bypassing the daemon
    const badTokenEnv = { ...liveEnv, B4WORK_TOKEN: "wrong-token-0123456789" };
    for (const cmd of [
      ["backup", "create"],
      ["export"],
      ["import", csvPath],
      ["mirror", "export", "notes"],
    ]) {
      const r = await runCli(cmd, { env: badTokenEnv, cwd: workCwd });
      expect(r.code, cmd.join(" ")).toBe(1);
      expect(r.stderr, cmd.join(" ")).toContain("token mismatch");
    }
  });

  it("rejects mutually exclusive --space + --create-space and --create-space with b4work_json imports", async () => {
    const dir = makeTempDir("b4work-import-flags-");
    const dbPath = join(dir, "state.sqlite");
    const fakeHome = join(dir, "home");
    mkdirSync(fakeHome, { recursive: true });

    const seed = new B4WorkCore(dbPath);
    seed.createSpace({ name: "Home", template: "project" });
    seed.createItem({ title: "Existing item" });
    seed.close();

    const env = { HOME: fakeHome, USERPROFILE: fakeHome };
    const csvPath = join(dir, "tasks.csv");
    writeFileSync(csvPath, "Title\nShould not import\n", "utf8");

    // 1. `--space` + `--create-space` rejected cleanly
    const conflict = await runCli(
      ["import", csvPath, "--space", "Home", "--create-space", "NewSpace", "--db", dbPath],
      { env },
    );
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toMatch(/either --space or --create-space/i);

    // 2. `--create-space` with b4work_json rejected for both `--format auto` and `--format b4work_json`
    const dumpPath = join(dir, "dump.json");
    const expRes = await runCli(["export", "--format", "json", "--out", dumpPath, "--db", dbPath], {
      env,
    });
    expect(expRes.code, expRes.stderr).toBe(0);

    for (const extra of [[], ["--format", "b4work_json"]]) {
      const badJson = await runCli(
        ["import", dumpPath, "--create-space", "Fresh", ...extra, "--db", dbPath],
        { env },
      );
      expect(badJson.code, extra.join(" ")).toBe(1);
      expect(badJson.stderr, extra.join(" ")).toContain("--create-space");
      expect(badJson.stderr, extra.join(" ")).toContain("b4work_json");
    }

    const checkCore = new B4WorkCore(dbPath);
    try {
      expect(checkCore.listItems().some((i) => i.title === "Should not import")).toBe(false);
    } finally {
      checkCore.close();
    }
  });

  it("resolveCliConnection ignores ambient envUrl when directSqliteOnly is set without host/port", async () => {
    const dir = makeTempDir("b4work-conn-direct-");
    const dbPath = join(dir, "direct.sqlite");
    const conn = await resolveCliConnection({
      dbPath,
      explicitDbFlag: true,
      directSqliteOnly: true,
      explicitHttpTarget: true,
      preferHostPortOverEnvUrl: false,
      envUrl: "http://127.0.0.1:1",
    });
    expect(conn).toEqual({ mode: "sqlite", dbPath });
  });

  it("emailWatcher.drain() and t3Work.drain() wait for in-flight background work before resolving", async () => {
    const dir = makeTempDir("b4work-drain-hooks-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    cleanups.push(() => core.close());

    // 1. emailWatcher.drain() awaits in-flight checkNow() / mailbox.close()
    let releaseClose!: () => void;
    let closeFinished = false;
    const watcher = createEmailWatcher(core, {
      dataDir: dir,
      openMailbox: async (_settings, signal) => ({
        isConnected: () => true,
        list: async () =>
          await new Promise((_res, rej) => {
            signal?.addEventListener("abort", () => rej(signal.reason), { once: true });
          }),
        readHeaders: async () => null,
        read: async () => null,
        checkFolder: async () => {},
        listThread: async () => [],
        file: async () => {},
        close: async () => {
          await new Promise<void>((res) => {
            releaseClose = res;
          });
          closeFinished = true;
        },
      }),
    });
    watcher.update({
      enabled: true,
      address: "tasks@example.com",
      password: "abcd efgh ijkl mnop",
      approvedSenders: ["alex@example.com"],
      doneFolder: "Done",
      since: "2026-12-01",
    });
    const checkPromise = watcher.checkNow().catch(() => {});
    await new Promise((r) => setTimeout(r, 15));

    let watcherDrained = false;
    const watcherDrain = watcher.drain().then(() => {
      watcherDrained = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(closeFinished).toBe(false);
    expect(watcherDrained).toBe(false);

    releaseClose();
    await Promise.all([checkPromise, watcherDrain]);
    expect(closeFinished).toBe(true);
    expect(watcherDrained).toBe(true);

    // 2. t3Work.drain() awaits in-flight check() / sync
    const { t3, app: fakeT3 } = createFakeT3();
    fakeT3.addProject("p1", "Demo", { folder: dir });
    let releaseT3!: () => void;
    let t3Started = false;
    let t3Finished = false;
    fakeT3.meanwhile = async () => {
      if (t3Started) return;
      t3Started = true;
      await new Promise<void>((res) => {
        releaseT3 = res;
      });
      t3Finished = true;
    };
    const t3Work = createT3Work(core, { t3 });
    await t3Work.update({
      enabled: true,
      syncThreads: true,
      model: MODEL,
    });
    // `update({ syncThreads: true })` kicked off an async check(); wait for meanwhile() to start
    await new Promise((r) => setTimeout(r, 15));
    expect(t3Started).toBe(true);

    let t3Drained = false;
    const t3Drain = t3Work.drain().then(() => {
      t3Drained = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(t3Finished).toBe(false);
    expect(t3Drained).toBe(false);

    releaseT3();
    await t3Drain;
    expect(t3Finished).toBe(true);
    expect(t3Drained).toBe(true);
  });
});
