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
});
