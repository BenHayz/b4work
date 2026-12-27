import type { SearchResult } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const HUMAN_TOKEN = "search-human-token-1234567890abcdef";
const AGENT_TOKEN = "search-agent-token-0987654321fedcba";

describe("the routes of the search", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => core.close());

  const get = (path: string, token = HUMAN_TOKEN) =>
    app.request(path, { headers: { authorization: `Bearer ${token}` } });
  const titles = async (path: string, token = HUMAN_TOKEN) => {
    const response = await get(path, token);
    expect(response.status, path).toBe(200);
    const { results } = (await response.json()) as { results: SearchResult[] };
    return results.map(({ title }) => title);
  };

  it("find archived items only for those who ask for them", async () => {
    core.createItem({ title: "Paint the door" });
    const shed = core.createItem({ title: "Paint the shed" });
    core.updateItem(shed.id, { archivedAt: "2026-12-20T10:00:00.000Z" });

    expect(await titles("/api/search?q=paint")).toEqual(["Paint the door"]);
    expect(await titles("/api/search?q=paint&includeArchived=false")).toEqual(["Paint the door"]);
    expect(await titles("/api/search?q=paint&includeArchived=true")).toEqual([
      "Paint the door",
      "Paint the shed",
    ]);
    expect((await get("/api/search?q=paint&includeArchived=maybe")).status).toBe(400);
  });

  it("read what someone opened last, in the same order, but only for people", async () => {
    const door = core.createItem({ title: "Paint the door" });
    const colors = core.createPage({ title: "Colors" });
    const gone = core.createItem({ title: "Paint the fence" });
    core.deleteItem(gone.id);

    const path = `/api/search/results?ids=${[colors.id, gone.id, door.id].join(",")}`;
    expect(await titles(path)).toEqual(["Colors", "Paint the door"]);
    expect((await get(path, AGENT_TOKEN)).status).toBe(403);
    expect((await get("/api/search/results")).status).toBe(400);
    expect((await get(`/api/search/results?ids=${Array(51).fill("a").join(",")}`)).status).toBe(
      400,
    );
  });
});
