import type { HistoryEntry } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const TOKEN = "history-human-token-1234567890";

describe("GET /api/history", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const get = (query: string) =>
    createApp(core, { authToken: TOKEN }).request(`/api/history${query}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });

  async function listEntries(query: string): Promise<HistoryEntry[]> {
    const { entries } = (await (await get(query)).json()) as { entries: HistoryEntry[] };
    return entries;
  }

  it("lists what changed in words, a part at a time", async () => {
    const item = core.createItem({ title: "Buy wood" });
    core.updateItem(item.id, { priority: "high" });

    const newest = await listEntries("?limit=1&entityType=item&actorType=user&q=wood");
    expect(newest).toEqual([
      expect.objectContaining({
        summary: 'Changed "Buy wood"',
        changes: [{ field: "priority", label: "Priority", before: "none", after: "high" }],
      }),
    ]);
    expect(newest[0]).not.toHaveProperty("patchAfter");

    expect(await listEntries(`?limit=1&beforeSeq=${newest[0]?.seq}`)).toEqual([
      expect.objectContaining({ summary: 'Added "Buy wood" to Intake', changes: [] }),
    ]);
    expect((await get("?limit=1000")).status).toBe(400);
  });

  it("filters history by threadId or batchId (#144)", async () => {
    const a = core.createItem(
      { title: "Chat A task" },
      { actor: { type: "agent", id: "claude-code" }, batchId: "batch-a", threadId: "thread-a" },
    );
    core.updateItem(
      a.id,
      { archivedAt: "2026-12-22T12:00:00.000Z" },
      { actor: { type: "agent", id: "claude-code" }, batchId: "batch-a", threadId: "thread-a" },
    );
    core.createItem(
      { title: "Chat B task" },
      { actor: { type: "agent", id: "codex" }, batchId: "batch-b", threadId: "thread-b" },
    );

    const byThread = await listEntries("?threadId=thread-a");
    expect(byThread.map((e) => e.summary)).toEqual([
      'Archived "Chat A task"',
      'Added "Chat A task" to Intake',
    ]);

    const byBatch = await listEntries("?batchId=batch-b");
    expect(byBatch.map((e) => e.summary)).toEqual(['Added "Chat B task" to Intake']);
  });
});
