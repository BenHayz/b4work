import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackupOffsiteStatus, BackupOffsiteSyncResult } from "@b4work/contracts";
import { B4WorkCore, setOffsiteWorkerTestHooks } from "@b4work/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";

const TEST_TOKEN = "offsite-isolation-test-token-0000";

const authHeaders = (contentType?: string): Record<string, string> => ({
  Authorization: `Bearer ${TEST_TOKEN}`,
  ...(contentType ? { "Content-Type": contentType } : {}),
});

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe("Off-site backup process isolation, staged progress, and daemon shutdown (#65)", () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-offsite-iso-")));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    setOffsiteWorkerTestHooks(null);
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves the off-site folder once the first backup lands, copies files with live progress, enforces single-flight, and keeps /files/* responsive while a folder hangs", async () => {
    const root = makeTempDir();
    const dbDir = join(root, "db");
    const offsiteDir = join(root, "copies");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(offsiteDir, { recursive: true });

    const core = new B4WorkCore(join(dbDir, "state.sqlite"));
    try {
      const app = createApp(core, {
        authToken: TEST_TOKEN,
        offsiteFilesWaitMs: 60,
      });

      // Upload 5 attached files and create 1 local backup
      const uploadedAddresses: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const upRes = await app.request(`/api/files?name=photo-${i}.txt`, {
          method: "POST",
          headers: authHeaders("application/octet-stream"),
          body: `photo-bytes-${i}`,
        });
        expect(upRes.status).toBe(201);
        const upJson = (await upRes.json()) as { file: { address: string } };
        uploadedAddresses.push(upJson.file.address);
      }

      const backupRes = await app.request("/api/backups", {
        method: "POST",
        headers: authHeaders("application/json"),
        body: "{}",
      });
      expect(backupRes.status).toBe(201);

      // Slow file copies (100ms each = 500ms total > offsiteFilesWaitMs 60ms):
      // folder must be saved immediately once the backup lands, and files copy in background with progress!
      let syncSpawns = 0;
      let statusSpawns = 0;
      setOffsiteWorkerTestHooks({
        directives: { fileCopyDelayMs: 100 },
        onSpawn: ({ op }) => {
          if (op === "sync") syncSpawns += 1;
          if (op === "status") statusSpawns += 1;
        },
      });

      const firstSyncRes = await app.request("/api/backups/offsite/sync", {
        method: "POST",
        headers: authHeaders("application/json"),
        body: JSON.stringify({ dir: offsiteDir, autoCopy: true }),
      });
      expect(firstSyncRes.status).toBe(200);
      const firstJson = (await firstSyncRes.json()) as {
        result: BackupOffsiteSyncResult;
        offsite: BackupOffsiteStatus;
      };

      // Folder is ALREADY saved even though files are still copying!
      expect(core.getBackupOffsiteConfig().dir).toBe(offsiteDir);
      expect(firstJson.result.copied).toHaveLength(1);
      expect(firstJson.result.filesInProgress).toBe(true);
      expect(firstJson.offsite.copyProgress?.phase).toBe("files");
      expect(firstJson.offsite.copyProgress?.totalFiles).toBe(5);
      expect(syncSpawns).toBe(1);
      // Status while actively copying must NOT spawn a separate worker
      expect(statusSpawns).toBe(0);

      // A second click / duplicate sync request joins single-flight instead of starting a second copy!
      const secondSyncRes = await app.request("/api/backups/offsite/sync", {
        method: "POST",
        headers: authHeaders("application/json"),
        body: "{}",
      });
      expect(secondSyncRes.status).toBe(200);
      expect(syncSpawns).toBe(1);

      // Polling GET /api/backups/offsite shows live progress and settles to 5 of 5 copied.
      await vi.waitFor(
        async () => {
          const pollRes = await app.request("/api/backups/offsite", { headers: authHeaders() });
          expect(pollRes.status).toBe(200);
          const { offsite } = (await pollRes.json()) as { offsite: BackupOffsiteStatus };
          expect(offsite.copyProgress).toBeUndefined();
          expect(offsite.destinationAccessible).toBe(true);
          expect(offsite.syncedCount).toBe(1);
          expect(offsite.totalFiles).toBe(5);
          expect(offsite.syncedFiles).toBe(5);
        },
        { timeout: 10_000, interval: 80 },
      );

      // Now simulate a hanging off-site folder: `/files/...` pictures MUST keep loading immediately!
      setOffsiteWorkerTestHooks({ directives: { hangAccess: true } });
      const hangingStatusReq = app.request("/api/backups/offsite", { headers: authHeaders() });
      const fileResponses = await Promise.all(
        uploadedAddresses.map((addr) => app.request(addr, { headers: authHeaders() })),
      );
      for (let i = 0; i < fileResponses.length; i += 1) {
        expect(fileResponses[i]?.status).toBe(200);
        expect(await fileResponses[i]?.text()).toBe(`photo-bytes-${i}`);
      }
      // Also verify GET /api/bootstrap stays instant while the off-site folder hangs
      const bootRes = await app.request("/api/bootstrap", { headers: authHeaders() });
      expect(bootRes.status).toBe(200);

      // Clean up the hanging status worker via core.close() in finally
      core.close();
      await hangingStatusReq;
    } finally {
      try {
        core.close();
      } catch {
        // Already closed above
      }
    }
  });

  it("daemon closes SQLite and force-exits after a short grace period even if a libuv I/O call lingers", async () => {
    if (process.platform === "win32") return;

    const root = makeTempDir();
    const dbPath = join(root, "state.sqlite");
    const fifoPath = join(root, "hang.fifo");
    try {
      execFileSync("mkfifo", [fifoPath]);
    } catch {
      return;
    }

    // Preload a blocked libuv fs/promises.open(fifo) call into the daemon child so we verify
    // the daemon's shutdown force-exit guard works even if a non-offsite I/O call ever hangs.
    const preloadPath = join(root, "hang-preload.mjs");
    writeFileSync(
      preloadPath,
      `import { open } from "node:fs/promises";
open(${JSON.stringify(fifoPath)}, "r").catch(() => {});
`,
      "utf8",
    );

    const port = await getFreePort();
    const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith("B4WORK_")),
    );
    const child = spawn(process.execPath, ["--import", preloadPath, entry], {
      env: {
        ...cleanEnv,
        B4WORK_DB_PATH: dbPath,
        B4WORK_PORT: String(port),
        B4WORK_SHUTDOWN_GRACE_MS: "400",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });

    try {
      await vi.waitFor(() => expect(existsSync(`${dbPath}.pid`)).toBe(true), { timeout: 10_000 });
      expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(401);

      const exitStart = Date.now();
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
        child.once("exit", (code, signal) => res({ code, signal }));
      });
      child.kill("SIGTERM");

      const result = await exited;
      const elapsedMs = Date.now() - exitStart;
      // Must exit promptly after closing SQLite instead of hanging forever in libuv teardown!
      expect(elapsedMs).toBeLessThan(4_000);
      expect(result.signal === "SIGKILL" || result.code === 0).toBe(true);
      expect(existsSync(`${dbPath}.pid`)).toBe(false);

      // SQLite was closed cleanly before exit and opens cleanly right away.
      const reopened = new B4WorkCore(dbPath);
      try {
        expect(reopened.listSpaces().length).toBeGreaterThanOrEqual(0);
      } finally {
        reopened.close();
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });
});
