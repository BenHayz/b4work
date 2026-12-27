import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runFocusCommand, runTrashCommand } from "../cli-commands.ts";

const HUMAN_TOKEN = "wave22-human-token-1234567890";
const AGENT_TOKEN = "wave22-agent-token-0987654321";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-wave22-"));
  tempDirs.push(dir);
  return join(dir, "state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 22A (v1.5.0) HTTP Security Boundaries, Shared Batch Undo & Dual-Mode CLI", () => {
  it("enforces human-only agentToken boundaries on Trash & Focus Extend, redacts repoPath on filtered Events, and supports shared-batch Focus+Complete Undo", async () => {
    const core = new B4WorkCore(":memory:");
    const app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
    });

    const humanHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${AGENT_TOKEN}`,
      "content-type": "application/json",
    };

    try {
      // Seed Space with repoPath + item + focus session
      const spRes = await app.request("/api/spaces", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          name: "Core Ops",
          template: "project",
          repoPath: "/tmp/secret-repo",
        }),
      });
      expect(spRes.status).toBe(201);
      const { space } = (await spRes.json()) as { space: { id: string } };

      const itemRes = await app.request("/api/items", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ spaceId: space.id, title: "Finish Deep Focus Task" }),
      });
      expect(itemRes.status).toBe(201);
      const { item } = (await itemRes.json()) as { item: { id: string } };

      const focusRes = await app.request("/api/focus/start", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ itemId: item.id, plannedMinutes: 25 }),
      });
      expect(focusRes.status).toBe(201);
      const { session } = (await focusRes.json()) as { session: { id: string } };

      // 1) Scoped agentToken blocked (403) on ALL Trash & Focus Extend routes + commands!
      expect((await app.request("/api/trash", { headers: agentHeaders })).status).toBe(403);
      expect(
        (
          await app.request("/api/trash/restore", {
            method: "POST",
            headers: agentHeaders,
            body: JSON.stringify({ entityType: "item", id: item.id }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/commands/trash.restore", {
            method: "POST",
            headers: agentHeaders,
            body: JSON.stringify({ entityType: "item", id: item.id }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/focus/${session.id}/extend`, {
            method: "POST",
            headers: agentHeaders,
            body: JSON.stringify({ addMinutes: 10 }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/commands/focus.extend", {
            method: "POST",
            headers: agentHeaders,
            body: JSON.stringify({ id: session.id, addMinutes: 10 }),
          })
        ).status,
      ).toBe(403);

      // Proposals block both focus.extend and trash.restore (422)
      expect(
        (
          await app.request("/api/proposals", {
            method: "POST",
            headers: agentHeaders,
            body: JSON.stringify({
              kind: "command",
              commandId: "focus.extend",
              title: "sneak",
              payload: { id: session.id, addMinutes: 5 },
              requestedBy: "bot",
            }),
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await app.request("/api/proposals", {
            method: "POST",
            headers: agentHeaders,
            body: JSON.stringify({
              kind: "command",
              commandId: "trash.restore",
              title: "sneak",
              payload: { entityType: "item", id: item.id },
              requestedBy: "bot",
            }),
          })
        ).status,
      ).toBe(422);

      // 2) Human extends focus session (+15m -> 40m)
      const extRes = await app.request(`/api/focus/${session.id}/extend`, {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ addMinutes: 15 }),
      });
      expect(extRes.status).toBe(200);
      const extData = (await extRes.json()) as { session: { plannedMinutes: number } };
      expect(extData.session.plannedMinutes).toBe(40);

      // 3) Shared X-B4Work-Batch-Id: Log Focus + Complete Task atomically reverted by ONE undoBatch!
      const sharedBatchId = "batch-focus-complete-atomic";
      const batchHeaders = { ...humanHeaders, "x-b4work-batch-id": sharedBatchId };
      expect(
        (
          await app.request(`/api/focus/${session.id}/complete`, {
            method: "POST",
            headers: batchHeaders,
            body: JSON.stringify({ actualMinutes: 20, note: "Done!" }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await app.request(`/api/items/${item.id}`, {
            method: "PATCH",
            headers: batchHeaders,
            body: JSON.stringify({ completedAt: new Date().toISOString() }),
          })
        ).status,
      ).toBe(200);
      expect(core.getItem(item.id)?.completedAt).not.toBeNull();
      expect(core.getActiveFocusSession()).toBeNull();

      // Single Undo Batch reverts BOTH item completion AND focus completion!
      const undoBatchRes = await app.request(`/api/batches/${sharedBatchId}/undo`, {
        method: "POST",
        headers: humanHeaders,
        body: "{}",
      });
      expect(undoBatchRes.status).toBe(200);
      expect(core.getItem(item.id)?.completedAt).toBeNull();
      expect(core.getActiveFocusSession()?.id).toBe(session.id);

      // 4) GET /api/events is blocked (403) for agentToken and /api/bootstrap hides repoPath & events!
      const agentEvRes = await app.request("/api/events?entityType=space&q=Core", {
        headers: agentHeaders,
      });
      expect(agentEvRes.status).toBe(403);
      expect(await agentEvRes.text()).not.toContain("/tmp/secret-repo");
      const agentBootRes = await app.request("/api/bootstrap", { headers: agentHeaders });
      expect(agentBootRes.status).toBe(200);
      const agentBootText = await agentBootRes.text();
      expect(agentBootText).not.toContain("/tmp/secret-repo");
      expect((JSON.parse(agentBootText) as { recentEvents: unknown[] }).recentEvents).toEqual([]);

      // 5) Trash list & restore via human token
      await app.request(`/api/items/${item.id}`, { method: "DELETE", headers: humanHeaders });
      const trashListRes = await app.request("/api/trash?entityType=item&q=Deep", {
        headers: humanHeaders,
      });
      expect(trashListRes.status).toBe(200);
      const trashList = (await trashListRes.json()) as { entries: Array<{ id: string }> };
      expect(trashList.entries.some((e) => e.id === item.id)).toBe(true);

      const restoreRes = await app.request("/api/trash/restore", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ entityType: "item", id: item.id }),
      });
      expect(restoreRes.status).toBe(200);
      expect(core.getItem(item.id)?.title).toBe("Finish Deep Focus Task");
    } finally {
      core.close();
    }
  });

  it("CLI `focus extend` and `trash list|restore` work across both direct SQLite and live HTTP daemon", async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const itm = core.createItem({ title: "CLI Trash Target" });
    core.startFocusSession({ plannedMinutes: 25, label: "CLI Sprint" });
    core.deleteItem(itm.id);
    core.close();

    // Direct SQLite mode: focus extend + trash list + trash restore by 6-char prefix!
    let stdout = "";
    let stderr = "";
    const io = {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
    };

    const extCode = await runFocusCommand({
      subcommand: "extend",
      minutes: 15,
      dbPath,
      explicitDbFlag: true,
      json: true,
      io,
    });
    expect(extCode).toBe(0);
    expect(JSON.parse(stdout).session.plannedMinutes).toBe(40);

    stdout = "";
    const listCode = await runTrashCommand({
      subcommand: "list",
      entityType: "item",
      dbPath,
      explicitDbFlag: true,
      json: true,
      io,
    });
    expect(listCode).toBe(0);
    expect(JSON.parse(stdout).entries.some((e: { id: string }) => e.id === itm.id)).toBe(true);

    stdout = "";
    const restoreCode = await runTrashCommand({
      subcommand: "restore",
      entityType: "item",
      idOrPrefix: itm.id.slice(0, 8),
      dbPath,
      explicitDbFlag: true,
      json: true,
      io,
    });
    expect(restoreCode).toBe(0);
    expect(JSON.parse(stdout).restored.id).toBe(itm.id);

    // Live HTTP daemon mode on ephemeral port :0!
    const liveCore = new B4WorkCore(dbPath);
    liveCore.deleteItem(itm.id);
    const app = createApp(liveCore, { authToken: HUMAN_TOKEN });
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.once("listening", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      stdout = "";
      stderr = "";
      const httpExt = await runFocusCommand({
        subcommand: "extend",
        minutes: 10,
        dbPath,
        host: "127.0.0.1",
        port: String(port),
        explicitHttpTarget: true,
        envToken: HUMAN_TOKEN,
        json: true,
        io,
      });
      expect(httpExt).toBe(0);
      expect(JSON.parse(stdout).session.plannedMinutes).toBe(50);

      stdout = "";
      const httpRestore = await runTrashCommand({
        subcommand: "restore",
        entityType: "item",
        idOrPrefix: itm.id.slice(0, 8),
        dbPath,
        host: "127.0.0.1",
        port: String(port),
        explicitHttpTarget: true,
        envToken: HUMAN_TOKEN,
        json: true,
        io,
      });
      expect(httpRestore).toBe(0);
      expect(JSON.parse(stdout).source).toBe("http");
      expect(JSON.parse(stdout).restored.id).toBe(itm.id);
      expect(stderr).toBe("");
    } finally {
      server.close();
      liveCore.close();
    }
  });

  it("CLI `trash restore` restores by full UUID and idPrefix even past 200 newer deleted items (MF-2)", async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const oldTarget = core.createItem({ title: "Buried Old Target" });
    core.deleteItem(oldTarget.id);
    for (let i = 0; i < 205; i += 1) {
      const filler = core.createItem({ title: `Filler ${i}` });
      core.deleteItem(filler.id);
    }
    core.close();

    let stdout = "";
    let stderr = "";
    const io = {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
    };

    // Full UUID bypasses 200-row scan directly
    const fullCode = await runTrashCommand({
      subcommand: "restore",
      entityType: "item",
      idOrPrefix: oldTarget.id,
      dbPath,
      explicitDbFlag: true,
      json: true,
      io,
    });
    expect(fullCode).toBe(0);
    expect(JSON.parse(stdout).restored.id).toBe(oldTarget.id);

    // Re-delete and restore by 8-char prefix via SQL idPrefix filtering
    const c2 = new B4WorkCore(dbPath);
    c2.deleteItem(oldTarget.id);
    // Push deleted_at back in time so it's buried past 200 newer rows!
    c2.conn.db
      .prepare("UPDATE items SET deleted_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(oldTarget.id);
    c2.close();

    stdout = "";
    stderr = "";
    const prefixCode = await runTrashCommand({
      subcommand: "restore",
      entityType: "item",
      idOrPrefix: oldTarget.id.slice(0, 8),
      dbPath,
      explicitDbFlag: true,
      json: true,
      io,
    });
    expect(prefixCode).toBe(0);
    expect(JSON.parse(stdout).restored.id).toBe(oldTarget.id);
    expect(stderr).toBe("");
  });

  it("POST /api/focus/:id/extend returns addedMinutes accurately for active, expired, and capped sessions (#37)", async () => {
    let now = new Date("2026-12-22T10:00:00.000Z");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const app = createApp(core, { authToken: HUMAN_TOKEN });
      const headers = {
        authorization: `Bearer ${HUMAN_TOKEN}`,
        "content-type": "application/json",
      };

      const session = core.startFocusSession({ plannedMinutes: 25, label: "Draft the letter" });

      // Active timer (10m elapsed) + 5m -> plannedMinutes 30, addedMinutes 5
      now = new Date("2026-12-22T10:10:00.000Z");
      const activeRes = await app.request(`/api/focus/${session.id}/extend`, {
        method: "POST",
        headers,
        body: JSON.stringify({ addMinutes: 5 }),
      });
      expect(activeRes.status).toBe(200);
      expect(await activeRes.json()).toMatchObject({
        session: { plannedMinutes: 30 },
        addedMinutes: 5,
      });

      // Expired timer (37m elapsed, 7m past 30m) + 5m -> plannedMinutes 42, addedMinutes 5
      now = new Date("2026-12-22T10:37:00.000Z");
      const expiredRes = await app.request(`/api/focus/${session.id}/extend`, {
        method: "POST",
        headers,
        body: JSON.stringify({ addMinutes: 5 }),
      });
      expect(expiredRes.status).toBe(200);
      expect(await expiredRes.json()).toMatchObject({
        session: { plannedMinutes: 42 },
        addedMinutes: 5,
      });

      // Expired near 240m cap (235m elapsed) + 15m -> plannedMinutes 240, addedMinutes 5
      now = new Date("2026-12-22T13:55:00.000Z");
      const cappedRes = await app.request(`/api/focus/${session.id}/extend`, {
        method: "POST",
        headers,
        body: JSON.stringify({ addMinutes: 15 }),
      });
      expect(cappedRes.status).toBe(200);
      expect(await cappedRes.json()).toMatchObject({
        session: { plannedMinutes: 240 },
        addedMinutes: 5,
      });

      // Already at 240m cap -> 422 validation error
      const overCapRes = await app.request(`/api/focus/${session.id}/extend`, {
        method: "POST",
        headers,
        body: JSON.stringify({ addMinutes: 5 }),
      });
      expect(overCapRes.status).toBe(422);
      expect(await overCapRes.text()).toMatch(/240-minute maximum/i);

      // Forgotten 25m session past 240m elapsed -> 422 validation error without altering plan
      core.cancelFocusSession(session.id);
      now = new Date("2026-12-22T15:00:00.000Z");
      const forgotten = core.startFocusSession({ plannedMinutes: 25, label: "Overnight" });
      now = new Date("2026-12-22T20:00:00.000Z"); // 300m elapsed
      const forgottenOverCapRes = await app.request(`/api/focus/${forgotten.id}/extend`, {
        method: "POST",
        headers,
        body: JSON.stringify({ addMinutes: 5 }),
      });
      expect(forgottenOverCapRes.status).toBe(422);
      expect(core.getActiveFocusSession()?.plannedMinutes).toBe(25);
    } finally {
      core.close();
    }
  });
});
