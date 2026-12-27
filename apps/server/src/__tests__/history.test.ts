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
        summary: 'Updated "Buy wood"',
        changes: [{ field: "priority", label: "Priority", before: "none", after: "high" }],
      }),
    ]);
    expect(newest[0]).not.toHaveProperty("patchAfter");

    expect(await listEntries(`?limit=1&beforeSeq=${newest[0]?.seq}`)).toEqual([
      expect.objectContaining({ summary: 'Added "Buy wood" to Intake', changes: [] }),
    ]);
    expect((await get("?limit=1000")).status).toBe(400);
  });
});
