import { execFile } from "node:child_process";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  B4WorkCore,
  createSqliteBackup,
  DISK_FULL_WRITE_MESSAGE,
  getBackupsDir,
  getFilesDir,
} from "@b4work/core";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { appCommands } from "../cli-app.ts";

const CLI = resolve(import.meta.dirname, "../cli.ts");
const HUMAN_TOKEN = "human-storage-token-0123456789abcdef";
const AGENT_TOKEN = "agent-storage-token-0123456789abcdef";

function headers(token = HUMAN_TOKEN, contentType = "application/json") {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": contentType,
  };
}

function corruptOpenTablePage(core: B4WorkCore, tableName: string): void {
  core.conn.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const row = core.conn.db
    .prepare("SELECT pageno FROM dbstat WHERE name = ? ORDER BY pageno DESC LIMIT 1")
    .get(tableName) as { pageno: number } | undefined;
  const pageSize = (core.conn.db.prepare("PRAGMA page_size;").get() as { page_size: number })
    .page_size;
  const pageCount = (core.conn.db.prepare("PRAGMA page_count;").get() as { page_count: number })
    .page_count;
  const targetPage = row?.pageno ?? pageCount;
  const fd = openSync(core.dbPath, "r+");
  try {
    writeSync(fd, Buffer.alloc(pageSize, 0xaa), 0, pageSize, (targetPage - 1) * pageSize);
  } finally {
    closeSync(fd);
  }
  core.conn.db.exec("PRAGMA cache_size = 0; PRAGMA shrink_memory;");
}

function runCli(
  args: string[],
  envExtra: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = {
    ...process.env,
    B4WORK_TOKEN: "",
    ...envExtra,
  };
  return new Promise((done) => {
    execFile(process.execPath, [CLI, ...args], { env }, (err, stdout, stderr) =>
      done({ code: err ? Number(err.code) : 0, stdout, stderr }),
    );
  });
}

describe("Storage errors on server routes and CLI (#77)", () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => unknown> = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns 507 DISK_FULL with plain language on SQLITE_FULL for item, page, and backup writes", async () => {
    const dir = makeTempDir("b4work-http-diskfull-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    cleanups.push(() => core.close());
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });

    const page = core.createPage({ title: "Notes", contentMd: "Initial" });

    // Simulate SQLITE_FULL (13) on the next writes
    const origPrepare = core.conn.db.prepare.bind(core.conn.db);
    const origExec = core.conn.db.exec.bind(core.conn.db);
    let failWrites = true;
    core.conn.db.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (failWrites && /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(sql)) {
        return new Proxy(stmt, {
          get(target, prop, receiver) {
            if (prop === "run") {
              return () => {
                throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      }
      return stmt;
    }) as typeof core.conn.db.prepare;

    const itemRes = await app.request("/api/items", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ title: "Buy milk" }),
    });
    expect(itemRes.status).toBe(507);
    const itemBody = (await itemRes.json()) as {
      error: string;
      code: string;
      details?: { kind?: string };
    };
    expect(itemBody).toMatchObject({
      error: DISK_FULL_WRITE_MESSAGE,
      code: "DISK_FULL",
      details: { kind: "disk_full" },
    });

    const pageRes = await app.request(`/api/pages/${page.id}`, {
      method: "PATCH",
      headers: headers(),
      body: JSON.stringify({ contentMd: "More notes", expectedVersion: page.version }),
    });
    expect(pageRes.status).toBe(507);
    expect(await pageRes.json()).toMatchObject({
      error: DISK_FULL_WRITE_MESSAGE,
      code: "DISK_FULL",
    });

    // POST /api/backups on disk full also returns 507 DISK_FULL
    core.conn.db.exec = ((sql: string) => {
      if (sql.includes("VACUUM INTO")) {
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      }
      return origExec(sql);
    }) as typeof core.conn.db.exec;
    const backupRes = await app.request("/api/backups", {
      method: "POST",
      headers: headers(),
      body: "{}",
    });
    expect(backupRes.status).toBe(507);
    const backupBody = (await backupRes.json()) as { error: string; code: string };
    expect(backupBody.code).toBe("DISK_FULL");
    expect(backupBody.error).toMatch(/disk is full/i);
    expect(backupBody.error).not.toBe("Internal server error");

    failWrites = false;
    core.conn.db.prepare = origPrepare;
    core.conn.db.exec = origExec;
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "returns a plain-language permission error naming the folder when uploading a file to a read-only files folder, and redacts host paths for agents",
    async () => {
      const dir = makeTempDir("b4work-http-files-perm-");
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      cleanups.push(() => core.close());
      const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
      const filesDir = getFilesDir(dbPath) ?? "";
      mkdirSync(filesDir, { recursive: true });
      chmodSync(filesDir, 0o555);
      cleanups.push(() => chmodSync(filesDir, 0o755));

      const res = await app.request("/api/files?name=photo.png", {
        method: "POST",
        headers: headers(HUMAN_TOKEN, "application/octet-stream"),
        body: new Uint8Array([137, 80, 78, 71]),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        error: string;
        code: string;
        details?: { kind?: string; path?: string };
      };
      expect(body.code).toBe("STORAGE_ERROR");
      expect(body.error).toContain("B4Work may not write to its folder:");
      expect(body.error).toContain(filesDir);
      expect(body.error).not.toContain(".part");
      expect(body.error).not.toBe("Internal server error");

      // Scoped agent requests must not leak host filesystem paths
      const agentRes = await app.request("/api/files?name=photo.png", {
        method: "POST",
        headers: headers(AGENT_TOKEN, "application/octet-stream"),
        body: new Uint8Array([137, 80, 78, 71]),
      });
      expect(agentRes.status).toBe(500);
      const agentBody = (await agentRes.json()) as {
        error: string;
        code: string;
        details?: { path?: string };
      };
      expect(agentBody.code).toBe("STORAGE_ERROR");
      expect(agentBody.error).toContain("B4Work may not write to its folder.");
      expect(agentBody.error).not.toContain(filesDir);
      expect(agentBody.details?.path).toBeUndefined();
    },
  );

  it("keeps GET /api/backups, GET /api/backups/offsite, verify, and restore working when DB is damaged, and /api/health?check=db detects corruption", async () => {
    const dir = makeTempDir("b4work-http-corrupt-health-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    cleanups.push(() => core.close());
    const app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      backupHomeDir: dir,
    });

    for (let i = 0; i < 60; i += 1) {
      core.createItem({ title: `Item ${i} ${"text ".repeat(30)}` });
    }
    const goodBackup = createSqliteBackup(core);

    // Corrupt items table directly without calling /api/bootstrap or /api/backups first
    corruptOpenTablePage(core, "items");

    // /api/health?check=db immediately detects the damaged database
    const healthRes = await app.request("/api/health?check=db", { headers: headers() });
    expect(healthRes.status).toBe(500);
    const healthBody = (await healthRes.json()) as {
      code: string;
      error: string;
      details?: { corrupt?: boolean; lastGoodBackup?: { filename: string } };
    };
    expect(healthBody.code).toBe("DATABASE_CORRUPT");
    expect(healthBody.details?.corrupt).toBe(true);
    expect(healthBody.details?.lastGoodBackup?.filename).toBe(goodBackup.filename);

    // Backup listing and offsite status still work while DB is damaged
    const listRes = await app.request("/api/backups", { headers: headers() });
    expect(listRes.status).toBe(200);
    const offsiteRes = await app.request("/api/backups/offsite", { headers: headers() });
    expect(offsiteRes.status).toBe(200);

    // Verify & restore recover cleanly
    const verifyRes = await app.request(
      `/api/backups/${encodeURIComponent(goodBackup.filename)}/verify`,
      { headers: headers() },
    );
    expect(verifyRes.status).toBe(200);
    const restoreRes = await app.request(
      `/api/backups/${encodeURIComponent(goodBackup.filename)}/restore`,
      { method: "POST", headers: headers(), body: "{}" },
    );
    expect(restoreRes.status).toBe(200);

    // Health check is green again after restore
    const afterHealth = await app.request("/api/health?check=db", { headers: headers() });
    expect(afterHealth.status).toBe(200);
  });

  it("reports damaged database in b4work status (plain & --json) instead of claiming it is running", async () => {
    const dir = makeTempDir("b4work-status-corrupt-");
    const dbPath = join(dir, "state.sqlite");
    const core = new B4WorkCore(dbPath);
    cleanups.push(() => core.close());

    for (let i = 0; i < 60; i += 1) {
      core.createItem({ title: `Status check item ${i} ${"body ".repeat(25)}` });
    }
    createSqliteBackup(core);

    const app = createApp(core, { authToken: HUMAN_TOKEN });
    const server = createHttpServer(getRequestListener(app.fetch));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    writeFileSync(join(dir, "daemon.token"), `${HUMAN_TOKEN}\n`, { mode: 0o600 });

    // Healthy status first
    const okLines: string[] = [];
    expect(await appCommands(dbPath, (l) => okLines.push(l)).status({ url: baseUrl })).toBe(true);
    expect(okLines[0]).toMatch(/^B4Work [\d.]+ is running at http/);

    // Corrupt items table while server is running
    corruptOpenTablePage(core, "items");

    const corruptLines: string[] = [];
    const okAfterCorrupt = await appCommands(dbPath, (l) => corruptLines.push(l)).status({
      url: baseUrl,
    });
    expect(okAfterCorrupt).toBe(false);
    const output = corruptLines.join("\n");
    expect(output).toContain("database is damaged");
    expect(output).toContain("b4work doctor");
    expect(output).toContain("b4work backup restore");
    expect(output).not.toMatch(/^B4Work [\d.]+ is running at/m);

    const jsonLines: string[] = [];
    const okJson = await appCommands(dbPath, (l) => jsonLines.push(l)).status({
      url: baseUrl,
      json: true,
    });
    expect(okJson).toBe(false);
    const parsed = JSON.parse(jsonLines.join("\n")) as {
      online: boolean;
      running: boolean;
      corrupt: boolean;
      code: string;
      error: string;
      backupsCount: number;
    };
    expect(parsed).toMatchObject({
      online: false,
      running: true,
      corrupt: true,
      code: "DATABASE_CORRUPT",
      backupsCount: 1,
    });
    expect(parsed.error).toContain("b4work doctor");
    expect(parsed.error).toContain("b4work backup restore");
  });

  it("reports damaged database in b4work status even when the daemon is stopped", async () => {
    const dir = makeTempDir("b4work-status-offline-corrupt-");
    const dbPath = join(dir, "state.sqlite");
    writeFileSync(dbPath, "not a sqlite database file at all".repeat(20));

    const lines: string[] = [];
    const ok = await appCommands(dbPath, (l) => lines.push(l)).status({
      url: "http://127.0.0.1:1",
    });
    expect(ok).toBe(false);
    const out = lines.join("\n");
    expect(out).toContain("database is damaged");
    expect(out).toContain("b4work doctor");
    expect(out).toContain("b4work backup restore");
  });

  it("reports disk-full error in b4work status when daemon returns 507 DISK_FULL", async () => {
    const dir = makeTempDir("b4work-status-diskfull-");
    const dbPath = join(dir, "state.sqlite");
    const server = createHttpServer((_req, res) => {
      res.writeHead(507, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: DISK_FULL_WRITE_MESSAGE,
          code: "DISK_FULL",
          details: { kind: "disk_full" },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    });
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    writeFileSync(join(dir, "daemon.token"), `${HUMAN_TOKEN}\n`, { mode: 0o600 });

    const lines: string[] = [];
    const ok = await appCommands(dbPath, (l) => lines.push(l)).status({ url: baseUrl });
    expect(ok).toBe(false);
    expect(lines.join("\n")).toContain(DISK_FULL_WRITE_MESSAGE);
    expect(lines.join("\n")).not.toMatch(/^B4Work [\d.]+ is running/m);
  });

  it("prints clean plain-language errors without stack traces when b4work serve fails on a damaged DB or read-only DB/folder", async () => {
    const probe = createNetServer().listen(0, "127.0.0.1");
    await new Promise<void>((r) => probe.once("listening", () => r()));
    const freePort = String((probe.address() as AddressInfo).port);
    await new Promise<void>((r) => probe.close(() => r()));

    const dir = makeTempDir("b4work-serve-errors-");
    const corruptDb = join(dir, "corrupt", "state.sqlite");
    mkdirSync(join(dir, "corrupt"), { recursive: true });
    writeFileSync(corruptDb, "corrupted bytes instead of sqlite header".repeat(20));

    const corruptRes = await runCli(["serve", "--db", corruptDb, "--port", freePort], {});
    expect(corruptRes.code).toBe(1);
    expect(corruptRes.stderr).toContain("Your B4Work database is damaged");
    expect(corruptRes.stderr).toContain("b4work doctor");
    expect(corruptRes.stderr).toContain("b4work backup restore");
    expect(corruptRes.stderr).not.toContain("file is not a database");
    expect(corruptRes.stderr).not.toMatch(/^\s+at\s+/m);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      // Read-only SQLite file
      const roFileDir = join(dir, "ro-file");
      const roDb = join(roFileDir, "state.sqlite");
      const setupCore = new B4WorkCore(roDb);
      setupCore.close();
      chmodSync(roDb, 0o444);
      cleanups.push(() => chmodSync(roDb, 0o600));

      const roFileRes = await runCli(["serve", "--db", roDb, "--port", freePort], {});
      expect(roFileRes.code).toBe(1);
      expect(roFileRes.stderr).toContain("B4Work may not write to");
      expect(roFileRes.stderr).toContain(roDb);
      expect(roFileRes.stderr).not.toContain("attempt to write a readonly database");
      expect(roFileRes.stderr).not.toMatch(/^\s+at\s+/m);

      // Read-only data folder
      const roFolderDir = join(dir, "ro-folder");
      const roFolderDb = join(roFolderDir, "state.sqlite");
      mkdirSync(roFolderDir, { recursive: true });
      chmodSync(roFolderDir, 0o555);
      cleanups.push(() => chmodSync(roFolderDir, 0o755));

      const roFolderRes = await runCli(["serve", "--db", roFolderDb, "--port", freePort], {});
      expect(roFolderRes.code).toBe(1);
      expect(roFolderRes.stderr).toContain("B4Work may not write to its folder:");
      expect(roFolderRes.stderr).toContain(roFolderDir);
      expect(roFolderRes.stderr).not.toMatch(/^\s+at\s+/m);

      // b4work start against the same read-only folder also gives a plain-language message
      const roStartRes = await runCli(["start", "--db", roFolderDb], {
        B4WORK_PORT: freePort,
      });
      expect(roStartRes.code).toBe(1);
      expect(roStartRes.stderr).toContain("B4Work may not write to its folder:");
      expect(roStartRes.stderr).toContain(roFolderDir);
      expect(roStartRes.stderr).not.toMatch(/^\s+at\s+/m);
      expect(getBackupsDir(roFolderDb)).toBe(join(roFolderDir, "backups"));
    }
  });
});
