import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  B4WorkCore,
  createSqliteBackup,
  syncBackupsToOffsiteDir,
  updateEmailSettings,
  updateT3Settings,
} from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { createEmailWatcher } from "../emailWatcher.ts";
import { createT3Work } from "../t3Work.ts";
import { createFakeT3, MODEL } from "./t3InMemory.ts";

const TOKEN = "restore-human-token-1234567890";
const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

describe("POST /api/backups/:filename/restore", () => {
  let dir: string;
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-restore-route-"));
    core = new B4WorkCore(join(dir, "data", "state.sqlite"));
    app = createApp(core, { authToken: TOKEN });
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function restore(filename: string) {
    return app.request(`/api/backups/${encodeURIComponent(filename)}/restore`, {
      method: "POST",
      headers,
    });
  }

  /** What a new tab is told about restores when it connects. */
  async function openTab() {
    const res = await app.request("/api/stream", { headers });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!/event: connected\ndata: .*\n\n/.test(text)) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Stream ended before it was connected");
      text += decoder.decode(value);
    }
    const data = /event: connected\ndata: (.*)\n\n/.exec(text)?.[1] ?? "";
    return { reader, restoredAt: JSON.parse(data).restoredAt as string | null };
  }

  it("restores the data and tells open tabs to start again", async () => {
    const { filename } = createSqliteBackup(core);
    core.createItem({ title: "Added after the backup" });
    const before = await openTab();
    expect(before.restoredAt).toBeNull();

    const res = await restore(filename);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(dir);
    const body = JSON.parse(text);
    expect(body).toMatchObject({ restore: { backupFilename: filename }, counts: { items: 0 } });

    expect((await before.reader.read()).done).toBe(true);
    const after = await openTab();
    expect(after.restoredAt).toBe(body.restore.at);
    await after.reader.cancel();

    const items = await app.request("/api/items", { headers });
    expect(await items.json()).toMatchObject({ items: [] });
    const list = await app.request("/api/backups", { headers });
    expect(await list.json()).toMatchObject({
      lastRestore: body.restore,
      backups: expect.arrayContaining([
        expect.objectContaining({ filename }),
        expect.objectContaining({ filename: body.restore.safetyCopyFilename }),
      ]),
    });
  });

  it("finds backups that are only in the folder for copies", async () => {
    core.createItem({ title: "Paint the fence" });
    const { filename } = createSqliteBackup(core);
    core.setBackupOffsiteConfig({ dir: join(dir, "drive") });
    await syncBackupsToOffsiteDir(core);
    rmSync(join(dir, "data", "backups"), { recursive: true });

    const check = await app.request(`/api/backups/${filename}/verify`, { headers });
    expect(await check.json()).toMatchObject({
      verification: { ok: true, filePath: filename, counts: { items: 1 } },
    });
    expect((await restore(filename)).status).toBe(200);
  });

  it("only takes the names of backups", async () => {
    createSqliteBackup(core);
    expect((await restore("../state.sqlite")).status).toBe(422);
    expect((await restore("state.sqlite")).status).toBe(422);
    expect((await restore("b4work-2020-01-01-000000.sqlite")).status).toBe(404);
  });

  it("browses backups in any folder read-only without copying into it, and restores colliding same-second backups with notBroughtAlong", async () => {
    const sharedDir = join(dir, "usb-backups");
    mkdirSync(sharedDir, { recursive: true });
    const sameSecond = new Date("2026-12-25T21:29:35.000Z");

    // Old computer creates a backup with Email, T3 Code, and an item and copies it to sharedDir
    const oldCore = new B4WorkCore(join(dir, "old", "state.sqlite"), { clock: () => sameSecond });
    let snapName = "";
    try {
      oldCore.createItem({ title: "Carry over from old laptop" });
      updateEmailSettings(oldCore, {
        enabled: true,
        address: "tasks@example.com",
        approvedSenders: ["alex@example.com"],
      });
      updateT3Settings(oldCore, { enabled: true });
      oldCore.setBackupOffsiteConfig({
        dir: sharedDir,
        autoCopy: true,
        computerName: "Alex's old laptop",
      });
      snapName = createSqliteBackup(oldCore).filename;
      await syncBackupsToOffsiteDir(oldCore);
    } finally {
      oldCore.close();
    }

    // New computer ALSO creates a local empty backup with the EXACT same filename
    core.close();
    core = new B4WorkCore(join(dir, "data", "state.sqlite"), { clock: () => sameSecond });
    app = createApp(core, { authToken: TOKEN });
    const localSnap = createSqliteBackup(core);
    expect(localSnap.filename).toBe(snapName);
    const beforeBrowse = readdirSync(sharedDir).sort();

    // POST /api/backups/browse finds the old computer's backup WITHOUT writing anything or saving offsite config
    const browseRes = await app.request("/api/backups/browse", {
      method: "POST",
      headers,
      body: JSON.stringify({ dir: sharedDir }),
    });
    expect(browseRes.status).toBe(200);
    const browseBody = (await browseRes.json()) as {
      dir: string;
      backups: Array<{ filename: string; computerName?: string | null; source?: string }>;
    };
    expect(browseBody.backups).toHaveLength(1);
    expect(browseBody.backups[0]).toMatchObject({
      filename: snapName,
      computerName: "Alex's old laptop",
      source: "folder",
    });
    expect(readdirSync(sharedDir).sort()).toEqual(beforeBrowse);
    expect(core.getBackupOffsiteConfig().dir).toBeNull();

    // Verify and restore via folder locator picks the old laptop's backup (1 item), NOT this computer's empty local backup!
    const qs = new URLSearchParams({
      source: "folder",
      computer: "Alex's old laptop",
      dir: browseBody.dir,
    });
    const verifyRes = await app.request(
      `/api/backups/${encodeURIComponent(snapName)}/verify?${qs.toString()}`,
      { headers },
    );
    expect(verifyRes.status).toBe(200);
    expect(await verifyRes.json()).toMatchObject({
      verification: { ok: true, counts: { items: 1 } },
    });

    const restoreRes = await app.request(`/api/backups/${encodeURIComponent(snapName)}/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        source: "folder",
        computerName: "Alex's old laptop",
        dir: browseBody.dir,
      }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = await restoreRes.json();
    expect(restoreBody).toMatchObject({
      counts: { items: 1 },
      notBroughtAlong: ["email", "t3", "backup_copies"],
      restore: {
        backupFilename: snapName,
        backupComputerName: "Alex's old laptop",
        notBroughtAlong: ["email", "t3", "backup_copies"],
      },
    });
    expect(core.listItems().map((i) => i.title)).toEqual(["Carry over from old laptop"]);
    // Still did not write anything into sharedDir or save it as offsite destination
    expect(readdirSync(sharedDir).sort()).toEqual(beforeBrowse);
    expect(core.getBackupOffsiteConfig().dir).toBeNull();

    // Folder picker in browse mode works for readable folders without requiring write/dbPath exclusions
    const pickApp = createApp(core, {
      authToken: TOKEN,
      pickBackupFolder: async () => sharedDir,
    });
    const pickBrowseRes = await pickApp.request("/api/backups/offsite/pick-folder", {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "browse" }),
    });
    expect(pickBrowseRes.status).toBe(200);
    expect(await pickBrowseRes.json()).toEqual({ canceled: false, dir: browseBody.dir });
  });

  it("resets emailWatcher and t3Work around online HTTP restore: aborts in-flight email checks, clears skipped cache, and cancels pending T3 undo timers", async () => {
    const dataDir = join(dir, "data");
    core.createItem({ title: "Before backup" });
    const { filename: snapName } = createSqliteBackup(core);

    // Prepare emailWatcher with a skipped email in InboxMemory + an in-flight read during restore
    let phase: "seed-skipped" | "block-on-read" | "after-restore" = "seed-skipped";
    let readStarted!: () => void;
    const readStartedPromise = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let releaseRead!: () => void;
    const releaseReadPromise = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const skippedHeaders = Buffer.from(
      [
        "Authentication-Results: mx.google.com; dmarc=fail header.from=example.com",
        "From: Alex <alex@example.com>",
        "To: tasks@example.com",
        "Subject: Spoofed subject",
        "Date: Tue, 22 Dec 2026 10:00:00 +0000",
        "Message-ID: <spoof@example.com>",
        "",
      ].join("\r\n"),
    );
    const validEmail = Buffer.from(
      [
        "Authentication-Results: mx.google.com; dmarc=pass header.from=example.com",
        "From: Alex <alex@example.com>",
        "To: tasks@example.com",
        "Subject: In-flight email that must not enter restored DB",
        "Date: Tue, 22 Dec 2026 10:05:00 +0000",
        "Message-ID: <inflight@example.com>",
        "",
        "Body from before restore",
      ].join("\r\n"),
    );

    const watcher = createEmailWatcher(core, {
      dataDir,
      openMailbox: async () => ({
        isConnected: () => true,
        list: async () => {
          if (phase === "seed-skipped") {
            return [
              {
                uid: 1,
                messageKey: "msg-skip",
                threadKey: "thread-skip",
                receivedAt: "2026-12-22T10:00:00.000Z",
              },
            ];
          }
          if (phase === "block-on-read") {
            return [
              {
                uid: 2,
                messageKey: "msg-inflight",
                threadKey: "thread-inflight",
                receivedAt: "2026-12-22T10:05:00.000Z",
              },
            ];
          }
          return [];
        },
        readHeaders: async (uid) => (uid === 1 ? skippedHeaders : validEmail),
        read: async () => {
          readStarted();
          await releaseReadPromise;
          return validEmail;
        },
        checkFolder: async () => {},
        listThread: async () => [],
        file: async () => {},
        close: async () => {},
      }),
    });

    watcher.update({
      enabled: true,
      address: "tasks@example.com",
      password: "abcd efgh ijkl mnop",
      approvedSenders: ["alex@example.com"],
      doneFolder: "Done",
      since: "2026-12-01T00:00:00.000Z",
    });

    // Seed InboxMemory.passedOver with a skipped email
    await watcher.checkNow();
    expect(watcher.getStatus().skipped).toHaveLength(1);
    expect(watcher.getStatus().lastCheckedAt).not.toBeNull();

    // Arm a pending T3 10-second Undo timer (short 50ms undoMs for test speed)
    const fake = createFakeT3();
    fake.app.addProject("shop", "Shop", { folder: dir });
    updateT3Settings(core, { enabled: true, model: MODEL });
    const t3Work = createT3Work(core, { t3: fake.t3, undoMs: 50 });
    const item = core.createItem({ title: "Pending T3 reply item" });
    core.askHuman(
      { itemId: item.id, question: "Proceed?" },
      { actor: { type: "agent", id: "codex" }, threadId: "t3:chat-restore-1" },
    );
    const { comment } = core.replyToItem({
      itemId: item.id,
      body: "Do not send after restore",
      handback: "agent",
    });
    const delivery = await t3Work.deliver(comment.id, { letsUndo: true });
    expect(delivery).toEqual({ status: "soon" });

    // Start an in-flight email check that blocks inside mailbox.read() right before addEmail()
    phase = "block-on-read";
    const inflightCheck = watcher.checkNow().catch((err: unknown) => err);
    await readStartedPromise;

    const wiredApp = createApp(core, { authToken: TOKEN, emailWatcher: watcher, t3Work });
    const restorePromise = wiredApp.request(
      `/api/backups/${encodeURIComponent(snapName)}/restore`,
      {
        method: "POST",
        headers,
      },
    );

    // Give restore a tick to enter resetForRestore() and abort the in-flight check, then release read()
    await new Promise((resolve) => setTimeout(resolve, 15));
    releaseRead();

    const [restoreRes, checkErr] = await Promise.all([restorePromise, inflightCheck]);
    expect(restoreRes.status).toBe(200);
    expect(checkErr).toBeInstanceOf(Error);

    // Wait past undoMs to verify the cancelled T3 undo timer never fires
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fake.app.sent).toEqual([]);

    // In-flight email check did NOT write into the freshly restored DB, and skipped cache was cleared
    expect(core.listItems().map((i) => i.title)).toEqual(["Before backup"]);
    expect(watcher.getStatus().skipped).toEqual([]);
    expect(watcher.getStatus().lastCheckedAt).toBeNull();

    // After restore resumes, both watcher and t3Work keep working cleanly
    phase = "after-restore";
    await expect(watcher.checkNow()).resolves.toMatchObject({ created: 0, updated: 0, filed: 0 });
    await expect(t3Work.check()).resolves.toBeUndefined();

    await Promise.all([watcher.drain(), t3Work.drain()]);
  });
});
