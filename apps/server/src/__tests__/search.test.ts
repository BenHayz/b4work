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

  it("reports inTrash only on empty searches when requested, strictly within agent Space scope", async () => {
    const allowed = core.createSpace({ name: "Website", template: "project" }).space;
    const closed = core.createSpace({ name: "Private", template: "project" }).space;
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: allowed.id, enabled: true });
    core.setModuleConfig("agents", { spaceId: closed.id, enabled: false });

    const allowedItem = core.createItem({
      spaceId: allowed.id,
      title: "Replace boiler valve",
      description: "Old valve details",
    });
    const closedItem = core.createItem({
      spaceId: closed.id,
      title: "Secret boiler notes",
    });
    const personalItem = core.createItem({ title: "Personal boiler bill" });
    core.deleteItem(allowedItem.id);
    core.deleteItem(closedItem.id);
    core.deleteItem(personalItem.id);

    // Without includeTrashCount=true, inTrash is omitted
    const plain = await get("/api/search?q=boiler", AGENT_TOKEN);
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ query: "boiler", results: [], total: 0, hasMore: false });

    // With includeTrashCount=true, agent sees only the 1 allowed Space match — never closed or personal
    const scoped = await get(
      "/api/search?q=boiler&includeArchived=true&includeTrashCount=true",
      AGENT_TOKEN,
    );
    expect(scoped.status).toBe(200);
    const scopedBody = await scoped.text();
    expect(JSON.parse(scopedBody)).toEqual({
      query: "boiler",
      results: [],
      total: 0,
      hasMore: false,
      inTrash: 1,
    });
    expect(scopedBody).not.toContain("Replace boiler valve");
    expect(scopedBody).not.toContain("Secret");
    expect(scopedBody).not.toContain("Personal");
    expect(scopedBody).not.toContain(allowedItem.id.slice(0, 8));

    // Closed Space query alone returns 0 (omitted) for agent, while human sees all 3
    const closedOnly = await get(
      "/api/search?q=Secret&includeArchived=true&includeTrashCount=true",
      AGENT_TOKEN,
    );
    expect(await closedOnly.json()).toEqual({
      query: "Secret",
      results: [],
      total: 0,
      hasMore: false,
    });

    const human = await get(
      "/api/search?q=boiler&includeArchived=true&includeTrashCount=true",
      HUMAN_TOKEN,
    );
    expect(await human.json()).toEqual({
      query: "boiler",
      results: [],
      total: 0,
      hasMore: false,
      inTrash: 3,
    });

    // Invalid query param value is rejected
    expect((await get("/api/search?q=boiler&includeTrashCount=maybe")).status).toBe(400);
  });

  it("keeps habit reorder, break, and all-notes routes human-only while allowing habit note search (#97, #126)", async () => {
    const habit = core.createHabit({ title: "Walk", targetPerWeek: 5 });
    core.logHabit({
      habitId: habit.id,
      dateKey: "2026-10-10",
      completed: true,
      note: "Autumn trail",
    });

    // Scoped agent token is forbidden from reordering or setting breaks directly
    const reorderAgent = await app.request("/api/habits/reorder", {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ids: [habit.id] }),
    });
    expect(reorderAgent.status).toBe(403);

    const breakAgent = await app.request("/api/habits/break", {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        habitIds: [habit.id],
        action: "start",
        from: "2026-12-22",
        to: null,
      }),
    });
    expect(breakAgent.status).toBe(403);

    const notesHuman = await get(`/api/habits/${habit.id}/notes`);
    expect(notesHuman.status).toBe(200);
    expect(await notesHuman.json()).toEqual({
      notes: [{ dateKey: "2026-10-10", completed: true, note: "Autumn trail" }],
    });

    expect(await titles("/api/search?q=autumn&entityType=habit")).toEqual(["Walk"]);
  });
});
