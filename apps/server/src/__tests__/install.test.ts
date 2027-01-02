import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Background, backgroundOf, thisComputer } from "../background.ts";
import { findOwnDaemon, stopDaemon } from "../daemonDiscovery.ts";
import {
  formatUninstallMessage,
  install,
  putDataBack,
  saveData,
  stopApp,
  uninstall,
} from "../install.ts";
import {
  acquireInstallLock,
  INSTALL_LOCK_BUSY_MESSAGE,
  INSTALL_LOCK_TOKEN_ENV,
  installLockPath,
  isInstallLocked,
} from "../installLock.ts";
import { type Layout, layoutOf } from "../paths.ts";

/** Stands in for B4Work: answers on its port, and can do what a bad release does. */
const APP = `
import { rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const version = "VERSION";
const dataDir = process.env.TEST_DATA_DIR ?? dirname(import.meta.dirname);
const dbPath = join(dataDir, "state.sqlite");
if (version.includes("upgrading")) {
  const db = new DatabaseSync(dbPath);
  db.exec("INSERT INTO schema_migrations VALUES (2); UPDATE notes SET text = 'upgraded'");
  db.close();
}
if (version.includes("mutating")) {
  const db = new DatabaseSync(dbPath);
  db.exec("UPDATE notes SET text = 'partial-mutation'");
  db.close();
}
if (version.includes("corrupting")) {
  writeFileSync(dbPath, "not-a-valid-sqlite-database-file");
}
if (version.includes("wal-damaged")) {
  writeFileSync(dbPath + "-wal", Buffer.alloc(4096, 0xff));
  writeFileSync(dbPath + "-shm", Buffer.alloc(4096, 0xff));
}
if (version.includes("crashing")) throw new Error(version + " has a bug");
if (version.includes("silent")) setInterval(() => {}, 1000);
else {
  const server = createServer((_, res) => res.writeHead(401).end(version));
  server.listen(Number(process.env.TEST_PORT), "127.0.0.1", () => {
    const { port } = server.address();
    writeFileSync(dbPath + ".pid", JSON.stringify({ pid: process.pid, host: "127.0.0.1", port }));
  });
}
`;

describe("installing", () => {
  let folder: string;
  let layout: Layout;
  let background: Background;
  let isRegistered: boolean;
  let port: number;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "b4work-install-"));
    layout = layoutOf(join(folder, "data", "state.sqlite"));
    port = await freePort();
    process.env.TEST_PORT = String(port);

    // Real processes, but nothing of this computer's own list of what starts at login
    const job = { node: process.execPath, command: layout.command, path: "", log: layout.log };
    const run = () => ({ ok: false, output: "" });
    const computer = { ...thisComputer, platform: "linux", run } as const;
    isRegistered = false;
    background = {
      ...backgroundOf(computer, job),
      isRegistered: () => isRegistered,
      register() {
        const before = isRegistered;
        isRegistered = true;
        return () => {
          isRegistered = before;
        };
      },
      unregister() {
        isRegistered = false;
      },
    };
  });

  afterEach(async () => {
    await stopDaemon(layout.dbPath);
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    delete process.env.TEST_PORT;
  });

  async function freePort(): Promise<number> {
    const server = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as { port: number };
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  function release(version: string): string {
    const dir = join(folder, version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "b4work.mjs"), APP.replace("VERSION", version));
    return dir;
  }

  const installVersion = (version: string, options: Partial<Parameters<typeof install>[0]> = {}) =>
    install({
      layout,
      background,
      releaseDir: release(version),
      port,
      secondsToStart: /crashing|silent/.test(version) ? 1 : 20,
      ...options,
    });

  const runningVersion = () =>
    fetch(`http://127.0.0.1:${port}`).then(
      (res) => res.text(),
      () => null,
    );
  const inDataDir = () => readdirSync(layout.dataDir).filter((name) => /^(app|port)/.test(name));

  function createData() {
    const db = new DatabaseSync(layout.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE schema_migrations (id INTEGER);
      INSERT INTO schema_migrations VALUES (1);
      CREATE TABLE notes (text TEXT);
      INSERT INTO notes VALUES ('Buy milk');
    `);
    db.close();
  }
  function note(path = layout.dbPath) {
    const db = new DatabaseSync(path, { readOnly: true });
    const row = db.prepare("SELECT text FROM notes").get();
    db.close();
    return row?.text;
  }
  const backups = () => {
    const dir = join(layout.dataDir, "backups");
    return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
  };

  it("puts the app in the data folder, starts it, and has it start at login", async () => {
    const url = `http://127.0.0.1:${port}`;
    expect(await installVersion("v1")).toEqual({ url, isNew: true });
    expect(await runningVersion()).toBe("v1");
    expect(isRegistered).toBe(true);
    expect(inDataDir()).toEqual(["app", "port"]);
    if (process.platform !== "win32") expect(statSync(layout.command).mode & 0o111).toBe(0o111);
  });

  it("updates on the same port, after saving the data", async () => {
    await installVersion("v1");
    createData();
    // Left behind by an update that was cut off
    mkdirSync(join(layout.dataDir, "app.new", "lib"), { recursive: true });
    mkdirSync(join(layout.dataDir, "app.old"));

    expect((await installVersion("v2 upgrading", { port: undefined })).isNew).toBe(false);
    expect(await runningVersion()).toBe("v2 upgrading");
    expect(inDataDir()).toEqual(["app", "port"]);
    expect(note()).toBe("upgraded");
    expect(backups().map(note)).toEqual(["Buy milk"]);
  });

  it("waits when the data can't be read yet, as on Windows right after the old version ended", async () => {
    await installVersion("v1");
    createData();

    // Cross-platform deterministic retry test (chmod 0 does not block reads on Windows)
    let attempts = 0;
    await installVersion("v2", {
      saveData: (dbPath) => {
        attempts += 1;
        if (attempts < 3) {
          const err = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        return saveData(dbPath);
      },
    });
    expect(attempts).toBe(3);
    expect(await runningVersion()).toBe("v2");
    expect(backups().map(note)).toEqual(["Buy milk"]);

    // On POSIX, also verify a real OS-level unreadable file retry with guaranteed timer cleanup
    if (process.platform !== "win32") {
      let posixAttempts = 0;
      chmodSync(layout.dbPath, 0);
      const timer = setTimeout(() => {
        try {
          chmodSync(layout.dbPath, 0o600);
        } catch {
          // Ignore if file was already removed
        }
      }, 400);
      try {
        await installVersion("v3", {
          saveData: (dbPath) => {
            posixAttempts += 1;
            return saveData(dbPath);
          },
        });
      } finally {
        clearTimeout(timer);
        try {
          chmodSync(layout.dbPath, 0o600);
        } catch {
          // Ignore if file was already removed
        }
      }
      expect(posixAttempts).toBeGreaterThanOrEqual(2);
      expect(await runningVersion()).toBe("v3");
    }
  });

  it.each(["v2 crashing", "v2 upgrading and crashing", "v2 silent"])(
    "puts the old version and its data back after %s",
    async (version) => {
      await installVersion("v1");
      createData();
      const update = installVersion(version, { port: undefined });
      await expect(update).rejects.toThrow(/did not start.*The version you had is running again/s);
      expect(await runningVersion()).toBe("v1");
      expect(note()).toBe("Buy milk");
      expect(isRegistered).toBe(true);
      expect(inDataDir()).toEqual(["app", "port"]);
    },
  );

  it("shows why the new version did not start", async () => {
    await installVersion("v1");
    await expect(installVersion("v2 crashing")).rejects.toThrow("v2 crashing has a bug");
  });

  it("goes back to the old version when the user presses Ctrl-C", async () => {
    await installVersion("v1");
    const cancel = new AbortController();
    const abortTimer = setTimeout(() => cancel.abort(new Error("Cancelled.")), 300);
    try {
      const update = installVersion("v2 silent", { signal: cancel.signal, secondsToStart: 30 });
      await expect(update).rejects.toThrow("Cancelled.\nThe version you had is running again.");
    } finally {
      clearTimeout(abortTimer);
    }
    expect(await runningVersion()).toBe("v1");
  });

  it("leaves an app alone that the user had stopped, when the update fails", async () => {
    await installVersion("v1");
    await stopApp(background, layout.dbPath);
    await expect(installVersion("v2 crashing")).rejects.toThrow(
      "The version you had is still there",
    );
    expect(await runningVersion()).toBe(null);
    expect(readFileSync(layout.command, "utf8")).toContain('"v1"');
  });

  it("leaves nothing behind when the first installation fails", async () => {
    await expect(installVersion("v1 crashing")).rejects.toThrow("Nothing was installed.");
    expect(inDataDir()).toEqual([]);
    expect(isRegistered).toBe(false);
  });

  it("changes nothing when another program uses the port", async () => {
    await installVersion("v1");
    const other = createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => other.once("listening", resolve));
    const taken = (other.address() as { port: number }).port;
    try {
      await expect(installVersion("v2", { port: taken })).rejects.toThrow(
        `Port ${taken} is in use by another program. Choose another one, for example: b4work install --port ${taken + 1}`,
      );
      expect(await runningVersion()).toBe("v1");
    } finally {
      other.close();
    }
  });

  it("goes on with the old version when an update was cut off between the two", async () => {
    await installVersion("v1");
    await stopApp(background, layout.dbPath);
    renameSync(layout.appDir, `${layout.appDir}.old`);
    await expect(installVersion("v2 crashing")).rejects.toThrow(
      "The version you had is still there",
    );
    expect(readFileSync(layout.command, "utf8")).toContain('"v1"');
  });

  it("takes over from one that runs in a terminal", async () => {
    const trial = release("v1");
    process.env.TEST_DATA_DIR = layout.dataDir;
    mkdirSync(layout.dataDir, { recursive: true });
    thisComputer.launch({
      node: process.execPath,
      command: join(trial, "b4work.mjs"),
      path: "",
      log: layout.log,
    });
    delete process.env.TEST_DATA_DIR;
    await expect.poll(() => findOwnDaemon(layout.dbPath), { timeout: 5000 }).toBeTruthy();

    await installVersion("v1.1");
    expect(await runningVersion()).toBe("v1.1");
  });

  it("can install itself again, to use another port", async () => {
    await installVersion("v1");
    port = await freePort();
    process.env.TEST_PORT = String(port);
    await installVersion("v1", { releaseDir: join(layout.appDir, ".") });
    expect(await runningVersion()).toBe("v1");
    expect(readFileSync(join(layout.dataDir, "port"), "utf8")).toBe(`${port}\n`);
  });

  it("keeps the files that agents were connected to before there were releases", async () => {
    mkdirSync(join(layout.appDir, "apps/server/src"), { recursive: true });
    for (const version of ["v1", "v2"]) {
      await installVersion(version);
      const file = (name: string) => readFileSync(join(layout.appDir, "apps/server/src", name));
      expect(file("mcp-entry.ts").toString()).toContain("lib/mcp.js");
      expect(file("cli.ts").toString()).toContain("b4work.mjs");
    }
  });

  it("removes the app and keeps the data", async () => {
    await installVersion("v1");
    createData();
    const result = await uninstall(layout, background);
    expect(await runningVersion()).toBe(null);
    expect(isRegistered).toBe(false);
    expect(existsSync(layout.appDir)).toBe(false);
    expect(note()).toBe("Buy milk");
    expect(result).toEqual({ dataDir: layout.dataDir, emailPasswordPath: null });
    const message = formatUninstallMessage(result);
    expect(message).toBe(`B4Work is removed. Your data is still in ${layout.dataDir}`);
    expect(message).not.toMatch(/password/i);
  });

  it("mentions a saved mailbox app password when uninstalling", async () => {
    await installVersion("v1");
    const passwordPath = join(layout.dataDir, "email.password");
    writeFileSync(passwordPath, "secret\n", { mode: 0o600 });

    const result = await uninstall(layout, background);
    expect(existsSync(passwordPath)).toBe(true);
    expect(result).toEqual({ dataDir: layout.dataDir, emailPasswordPath: passwordPath });
    const message = formatUninstallMessage(result);
    expect(message).toContain(`B4Work is removed. Your data is still in ${layout.dataDir}`);
    expect(message).toContain(passwordPath);
    expect(message).toMatch(/app password/i);
  });

  it("blocks overlapping install() calls via install.lock without disturbing app.old or running app", async () => {
    await installVersion("v1");
    createData();

    // Simulate an active installer that has already moved app -> app.old and holds install.lock
    const lock = acquireInstallLock(layout.dataDir, { source: "test-holder" });
    expect(lock).not.toBeNull();
    const oldMarker = join(`${layout.appDir}.old`, "marker.txt");
    mkdirSync(`${layout.appDir}.old`, { recursive: true });
    writeFileSync(oldMarker, "in-progress-swap");

    try {
      await expect(installVersion("v2")).rejects.toThrow(INSTALL_LOCK_BUSY_MESSAGE);
      expect(existsSync(oldMarker)).toBe(true);
      expect(await runningVersion()).toBe("v1");
    } finally {
      lock?.release();
      rmSync(`${layout.appDir}.old`, { recursive: true, force: true });
    }

    // Once released, the next install succeeds cleanly
    await installVersion("v2");
    expect(await runningVersion()).toBe("v2");
    expect(existsSync(installLockPath(layout.dataDir))).toBe(false);
  });

  it("recovers from stale install.lock files (dead PID or expired timestamp) and enforces token ownership", async () => {
    mkdirSync(layout.dataDir, { recursive: true });
    const lockPath = installLockPath(layout.dataDir);

    // 1. Dead PID lock is reclaimed automatically
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_999,
        token: "dead-pid-token",
        startedAt: new Date().toISOString(),
        source: "crashed",
      }),
    );
    expect(isInstallLocked(layout.dataDir, { isProcessAlive: () => false })).toBe(false);
    const deadReclaimed = acquireInstallLock(layout.dataDir, { isProcessAlive: () => false });
    expect(deadReclaimed).not.toBeNull();
    expect(deadReclaimed?.inherited).toBe(false);
    deadReclaimed?.release();
    expect(existsSync(lockPath)).toBe(false);

    // 2. Expired timestamp lock (simulating PID reuse after reboot) is reclaimed even when PID is alive
    const oldTime = Date.now() - 10 * 60 * 1000;
    const firstLock = acquireInstallLock(layout.dataDir, { now: oldTime, source: "old-holder" });
    expect(firstLock).not.toBeNull();
    expect(isInstallLocked(layout.dataDir, { staleMs: 60_000 })).toBe(false);

    const secondLock = acquireInstallLock(layout.dataDir, {
      staleMs: 60_000,
      source: "new-holder",
    });
    expect(secondLock).not.toBeNull();
    expect(secondLock?.token).not.toBe(firstLock?.token);

    // Calling release() on the superseded handle must NOT remove the new holder's lock
    firstLock?.release();
    expect(existsSync(lockPath)).toBe(true);
    expect(isInstallLocked(layout.dataDir, { staleMs: 60_000 })).toBe(true);

    // 3. Inherited parent lock token lets child install proceed and clears env var
    process.env[INSTALL_LOCK_TOKEN_ENV] = secondLock?.token ?? "";
    const inherited = acquireInstallLock(layout.dataDir, { staleMs: 60_000 });
    expect(inherited?.inherited).toBe(true);
    expect(process.env[INSTALL_LOCK_TOKEN_ENV]).toBeUndefined();
    inherited?.release(); // No-op: parent still owns lock
    expect(existsSync(lockPath)).toBe(true);

    // Wrong token is rejected
    expect(acquireInstallLock(layout.dataDir, { inheritedToken: "wrong-token" })).toBeNull();

    secondLock?.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it.each([
    "v2 corrupting and crashing",
    "v2 wal-damaged and crashing",
    "v2 mutating and crashing",
  ])("restores backup atomically and recovers cleanly after %s", async (version) => {
    await installVersion("v1");
    createData();

    await expect(installVersion(version, { port: undefined })).rejects.toThrow(
      /did not start.*The version you had is running again/s,
    );
    expect(await runningVersion()).toBe("v1");
    expect(note()).toBe("Buy milk");

    // No leftover .partial restore files
    const partials = readdirSync(layout.dataDir).filter((name) => name.includes(".partial"));
    expect(partials).toEqual([]);
  });

  it("putDataBack recovers unconditionally when dbPath is damaged, missing, or has a corrupt WAL", () => {
    mkdirSync(layout.dataDir, { recursive: true });
    createData();
    const backup = join(layout.dataDir, "backup.sqlite");
    const db = new DatabaseSync(layout.dbPath, { readOnly: true });
    db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    db.close();

    // 1. Damaged dbPath (unreadable bytes) -> countUpgrades throws, caught, backup restored atomically
    writeFileSync(layout.dbPath, "corrupted-bytes");
    writeFileSync(`${layout.dbPath}-wal`, "stale-wal");
    writeFileSync(`${layout.dbPath}-shm`, "stale-shm");
    putDataBack(layout.dbPath, backup);
    expect(note()).toBe("Buy milk");
    expect(existsSync(`${layout.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${layout.dbPath}-shm`)).toBe(false);
    expect(readdirSync(layout.dataDir).filter((name) => name.includes(".partial"))).toEqual([]);

    // 2. Missing dbPath -> restored cleanly from backup
    rmSync(layout.dbPath, { force: true });
    putDataBack(layout.dbPath, backup);
    expect(note()).toBe("Buy milk");

    // 3. WAL-mode database with a corrupted/unrecovered WAL file -> caught and restored cleanly
    const walDb = new DatabaseSync(layout.dbPath);
    walDb.exec("PRAGMA journal_mode = WAL; UPDATE notes SET text = 'corrupted-pending';");
    walDb.close();
    writeFileSync(`${layout.dbPath}-wal`, Buffer.alloc(4096, 0xff));
    writeFileSync(`${layout.dbPath}-shm`, Buffer.alloc(4096, 0xff));
    putDataBack(layout.dbPath, backup);
    expect(note()).toBe("Buy milk");
    expect(existsSync(`${layout.dbPath}-wal`)).toBe(false);
    expect(existsSync(`${layout.dbPath}-shm`)).toBe(false);

    // 4. Failed renameSync in putDataBack MUST NOT unlink existing -wal/-shm/-journal sidecars!
    writeFileSync(`${layout.dbPath}-wal`, "preserve-wal");
    writeFileSync(`${layout.dbPath}-shm`, "preserve-shm");
    writeFileSync(`${layout.dbPath}-journal`, "preserve-journal");
    expect(() =>
      putDataBack(layout.dbPath, backup, {
        forceRestore: true,
        renameFile: () => {
          const err = new Error("EBUSY: simulated rename error") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        },
      }),
    ).toThrow(/simulated rename error/);
    expect(readFileSync(`${layout.dbPath}-wal`, "utf8")).toBe("preserve-wal");
    expect(readFileSync(`${layout.dbPath}-shm`, "utf8")).toBe("preserve-shm");
    expect(readFileSync(`${layout.dbPath}-journal`, "utf8")).toBe("preserve-journal");
    expect(readdirSync(layout.dataDir).filter((name) => name.includes(".partial"))).toEqual([]);
  });

  it("saveData falls back from readOnly to read-write on SQLITE_READONLY_RECOVERY for unrecovered WAL databases", () => {
    mkdirSync(layout.dataDir, { recursive: true });
    const srcDb = new DatabaseSync(layout.dbPath);
    srcDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE schema_migrations (id INTEGER);
      INSERT INTO schema_migrations VALUES (1);
      CREATE TABLE notes (text TEXT);
      INSERT INTO notes VALUES ('Unrecovered WAL note');
    `);
    // Snapshot raw db + wal (NO -shm!) to simulate a crashed WAL DB needing recovery
    const unrecPath = join(layout.dataDir, "unrecovered.sqlite");
    writeFileSync(unrecPath, readFileSync(layout.dbPath));
    writeFileSync(`${unrecPath}-wal`, readFileSync(`${layout.dbPath}-wal`));
    srcDb.close();

    const modes: boolean[] = [];
    const backupPath = saveData(unrecPath, {
      openDb: (p, opts) => {
        const ro = Boolean(opts?.readOnly);
        modes.push(ro);
        if (ro) {
          const err = new Error("attempt to write a readonly database") as Error & {
            errcode?: number;
            errstr?: string;
          };
          err.errcode = 264; // SQLITE_READONLY_RECOVERY
          err.errstr = "SQLITE_READONLY_RECOVERY";
          throw err;
        }
        return new DatabaseSync(p);
      },
    });
    expect(modes).toEqual([true, false]);
    expect(note(backupPath)).toBe("Unrecovered WAL note");
  });
});
