import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ItemTimelineEntry } from "@b4work/contracts";
import { addFile, B4WorkCore, createSqliteBackup } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { describeHistory } from "../mcp/describe.ts";

const HUMAN_TOKEN = "purge-74-human-token-1234567890";
const AGENT_TOKEN = "purge-74-agent-token-0987654321";

describe("Permanent purge, history redaction, and backup deletion HTTP endpoints (#74)", () => {
  let dir: string;
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;
  let now: Date;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-server-purge-74-"));
    now = new Date("2026-12-26T12:00:00.000Z");
    core = new B4WorkCore(join(dir, "data", "state.sqlite"), { clock: () => now });
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function req(token: string, method: string, path: string, body?: unknown) {
    const hasBody = method !== "GET" && method !== "DELETE";
    return app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(hasBody ? { "content-type": "application/json" } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  }

  it("refuses scoped agent tokens with 403 on purge, redact, page revision delete, and backup deletion routes", async () => {
    const item = core.createItem({ title: "Secret item" });
    const [ev] = core.listEvents({ limit: 1 });
    core.deleteItem(item.id);

    const page = core.createPage({ title: "Secret page", contentMd: "v1" });
    now = new Date("2026-12-26T12:20:00.000Z");
    core.updatePage(page.id, { contentMd: "v2" });
    const olderRev = core.listPageRevisions(page.id)[1];

    const backup = createSqliteBackup(core);

    const attempts: Array<[string, string, unknown?]> = [
      ["POST", "/api/trash/purge", { entityType: "item", id: item.id }],
      ["POST", `/api/events/${ev?.id}/redact`, {}],
      ["DELETE", `/api/pages/${page.id}/revisions/${olderRev?.id}`],
      ["POST", "/api/backups/delete-older", { filenames: [backup.filename] }],
      ["DELETE", `/api/backups/${backup.filename}`],
    ];

    for (const [method, path, body] of attempts) {
      const res = await req(AGENT_TOKEN, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("returns 404 on /files/<purgedId>/scan.txt after purging an item while keeping referenced files at 200", async () => {
    const scan = addFile(core, {
      name: "scan.txt",
      content: new TextEncoder().encode("sensitive scan"),
    });
    const keep = addFile(core, {
      name: "keep.txt",
      content: new TextEncoder().encode("keep this"),
    });

    const itemToPurge = core.createItem({
      title: "Item with scan",
      description: `See [scan.txt](${scan.address})`,
    });
    core.createItem({
      title: "Other item",
      description: `See [keep.txt](${keep.address})`,
    });

    core.updateItem(itemToPurge.id, { description: "Link removed" });
    core.deleteItem(itemToPurge.id);

    // Before purge, both files are served with 200
    expect((await req(HUMAN_TOKEN, "GET", scan.address)).status).toBe(200);
    expect((await req(HUMAN_TOKEN, "GET", keep.address)).status).toBe(200);

    const purgeRes = await req(HUMAN_TOKEN, "POST", "/api/trash/purge", {
      entityType: "item",
      id: itemToPurge.id,
    });
    expect(purgeRes.status).toBe(200);
    const purgeBody = (await purgeRes.json()) as { purged: { deletedFiles: string[] } };
    expect(purgeBody.purged.deletedFiles).toHaveLength(1);

    // After purge, purged file returns 404 and preserved file still returns 200!
    expect((await req(HUMAN_TOKEN, "GET", scan.address)).status).toBe(404);
    expect((await req(HUMAN_TOKEN, "GET", keep.address)).status).toBe(200);
  });

  it("hides redacted secret text completely from agent timeline & MCP b4work_get_item history reads", async () => {
    const item = core.createItem({
      title: "Server access",
      description: "The login is admin / plum-tart-4821",
    });
    core.updateItem(item.id, { description: "The login is in the safe." });
    const [editEvent] = core.listEvents({ limit: 1 });

    // Before redaction, agent timeline contains the secret
    const beforeRes = await req(AGENT_TOKEN, "GET", `/api/items/${item.id}/timeline`);
    expect(beforeRes.status).toBe(200);
    expect(await beforeRes.text()).toContain("plum-tart-4821");

    // Human redacts the history event
    const redactRes = await req(HUMAN_TOKEN, "POST", `/api/events/${editEvent?.id}/redact`, {});
    expect(redactRes.status).toBe(200);
    const redactJson = (await redactRes.json()) as {
      event: { summary: string; redacted: boolean; undoable: boolean };
    };
    expect(redactJson.event).toMatchObject({
      summary: "Notes changed",
      redacted: true,
      undoable: false,
    });

    // Agent timeline & MCP describeHistory now have ZERO occurrences of plum-tart-4821!
    const afterRes = await req(AGENT_TOKEN, "GET", `/api/items/${item.id}/timeline`);
    expect(afterRes.status).toBe(200);
    const afterText = await afterRes.text();
    expect(afterText).not.toContain("plum-tart-4821");

    const parsed = JSON.parse(afterText) as { entries: ItemTimelineEntry[] };
    const mcpHistory = describeHistory(parsed.entries);
    expect(JSON.stringify(mcpHistory)).not.toContain("plum-tart-4821");
    expect(mcpHistory).toContainEqual(
      expect.objectContaining({ text: "Notes changed", redacted: true }),
    );
  });

  it("deletes earlier local backups via POST /api/backups/delete-older and rejects invalid filenames", async () => {
    now = new Date("2026-12-26T10:00:00.000Z");
    const b1 = createSqliteBackup(core);
    now = new Date("2026-12-26T11:00:00.000Z");
    const b2 = createSqliteBackup(core);

    const bad = await req(HUMAN_TOKEN, "POST", "/api/backups/delete-older", {
      filenames: ["../state.sqlite"],
    });
    expect(bad.status).toBe(422);

    now = new Date("2026-12-26T12:00:00.000Z");
    const ok = await req(HUMAN_TOKEN, "POST", "/api/backups/delete-older", {
      filenames: [b1.filename, b2.filename],
      createFreshBackup: true,
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      deletedCount: number;
      freshBackup: { filename: string } | null;
      remainingBackups: Array<{ filename: string }>;
    };
    expect(body.deletedCount).toBe(2);
    expect(body.freshBackup).not.toBeNull();
    expect(body.remainingBackups).toHaveLength(1);
  });
});
