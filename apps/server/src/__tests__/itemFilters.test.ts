import type { Item } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const TOKEN = "item-filters-human-token-1234567890";

describe("GET /api/items", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const get = (query: Record<string, string>) =>
    createApp(core, { authToken: TOKEN }).request(`/api/items?${new URLSearchParams(query)}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });

  it("takes several values for a filter, and counts everything that matches", async () => {
    const { space, statuses } = core.createSpace({ name: "Garden", template: "project" });
    const [todo, doing] = ["todo", "in_progress"].map(
      (group) => statuses.find((st) => st.group === group)?.id ?? "",
    );
    const label = core.createLabel({ spaceId: space.id, name: "Spring" });
    const shared = { spaceId: space.id, labelIds: [label.id] };
    core.createItem({ ...shared, title: "Sow peas", statusId: todo, priority: "high" });
    core.createItem({ ...shared, title: "Sow beans", statusId: doing, waitingOn: "me" });
    core.createItem({ ...shared, title: "Mow the lawn", statusId: todo });

    const res = await get({
      spaceId: space.id,
      statusId: `${todo},${doing}`,
      labelId: `${label.id},deleted-label`,
      priority: "high,none",
      waitingOn: "me,none",
      titleContains: "sow",
      openFirst: "true",
      limit: "1",
    });

    expect(res.status).toBe(200);
    const list = (await res.json()) as { items: Array<{ title: string }>; total: number };
    expect(list.items).toHaveLength(1);
    expect(list.total).toBe(2);
  });

  it("only lists what repeats when asked to", async () => {
    const repeatRule = { frequency: "weekly", interval: 1, from: "scheduled" } as const;
    core.createItem({ title: "Water the plants", repeatRule });
    core.createItem({ title: "Fix the leak" });
    const res = await get({ repeating: "true" });
    const { items, total } = (await res.json()) as { items: Item[]; total: number };
    expect([items.map(({ title }) => title), total]).toEqual([["Water the plants"], 1]);
  });

  it("puts the most urgent first when asked to", async () => {
    core.createItem({ title: "Sharpen the shears" });
    core.createItem({ title: "Fix the leak", priority: "urgent" });
    core.createItem({ title: "Order seeds", priority: "medium" });
    const res = await get({ urgentFirst: "true" });
    const { items } = (await res.json()) as { items: Array<{ title: string }> };
    expect(items.map(({ title }) => title)).toEqual([
      "Fix the leak",
      "Order seeds",
      "Sharpen the shears",
    ]);
  });

  it("refuses values that don't exist, instead of ignoring the filter", async () => {
    expect((await get({ statusId: "" })).status).toBe(422);
    expect((await get({ priority: "" })).status).toBe(400);
    expect((await get({ waitingOn: "" })).status).toBe(400);
    expect((await get({ priority: "high,soon" })).status).toBe(400);
    expect((await get({ waitingOn: "me,nobody" })).status).toBe(400);
    expect((await get({ sortBy: "bogus" })).status).toBe(400);
    expect((await get({ sortDir: "sideways" })).status).toBe(400);
    expect((await get({ date: "not-a-date" })).status).toBe(400);
    expect((await get({ waitingOn: "me,agent,other,date,none,any" })).status).toBe(200);
  });

  it("sorts globally on the server and returns group counts when asked", async () => {
    const { space, statuses } = core.createSpace({ name: "Garden", template: "project" });
    const statusId = (group: string) => statuses.find((st) => st.group === group)?.id ?? "";
    const backlog = statusId("backlog");
    const todo = statusId("todo");
    const done = statusId("done");
    core.createItem({
      spaceId: space.id,
      title: "Later deadline",
      statusId: backlog,
      priority: "low",
      dueAt: "2026-12-20T23:59:59.000Z",
    });
    core.createItem({
      spaceId: space.id,
      title: "No deadline",
      statusId: todo,
      priority: "high",
    });
    core.createItem({
      spaceId: space.id,
      title: "Earliest deadline",
      statusId: done,
      priority: "urgent",
      dueAt: "2026-12-01T23:59:59.000Z",
    });

    const res = await get({
      spaceId: space.id,
      sortBy: "dueAt",
      sortDir: "asc",
      includeCounts: "true",
      limit: "2",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Item[];
      total: number;
      hasMore: boolean;
      groupCounts?: {
        status: Record<string, number>;
        priority: Record<string, number>;
      };
    };
    expect(body.items.map((item) => item.title)).toEqual(["Earliest deadline", "Later deadline"]);
    expect(body.total).toBe(3);
    expect(body.hasMore).toBe(true);
    expect(body.groupCounts?.status).toEqual({ [backlog]: 1, [todo]: 1, [done]: 1 });
    expect(body.groupCounts?.priority).toEqual({ high: 1, low: 1, done: 1 });
  });

  it("uses the caller's date query parameter to bucket schedule group counts", async () => {
    const { space } = core.createSpace({ name: "Garden", template: "project" });
    core.createItem({ spaceId: space.id, title: "Day A", scheduledFor: "2026-12-22" });
    core.createItem({ spaceId: space.id, title: "Day B", scheduledFor: "2026-12-23" });

    const resA = await get({ spaceId: space.id, includeCounts: "true", date: "2026-12-22" });
    expect(resA.status).toBe(200);
    const bodyA = (await resA.json()) as { groupCounts?: { schedule: Record<string, number> } };
    expect(bodyA.groupCounts?.schedule).toEqual({ today: 1, tomorrow: 1 });

    const resB = await get({ spaceId: space.id, includeCounts: "true", date: "2026-12-23" });
    expect(resB.status).toBe(200);
    const bodyB = (await resB.json()) as { groupCounts?: { schedule: Record<string, number> } };
    expect(bodyB.groupCounts?.schedule).toEqual({ earlier: 1, today: 1 });
  });

  it("enforces per-Space Agents isolation on /api/items, /api/smart-views/:id/items, and /api/bootstrap and supports >200-item Smart View sort overrides", async () => {
    const app = createApp(core, { authToken: TOKEN });
    const req = (path: string) =>
      app.request(path, { headers: { authorization: `Bearer ${TOKEN}` } });

    const openSpace = core.createSpace({ name: "Open", template: "project" }).space;
    const closedSpace = core.createSpace({ name: "Closed", template: "project" }).space;

    const openAgent = core.createItem({
      spaceId: openSpace.id,
      title: "Open agent item",
      priority: "high",
      waitingOn: "agent",
    });
    const closedAgent = core.createItem({
      spaceId: closedSpace.id,
      title: "Closed agent item",
      priority: "high",
      waitingOn: "agent",
      waitingNote: "Private note",
    });
    const noSpaceAgent = core.createItem({
      spaceId: null,
      title: "No Space agent item",
      priority: "high",
      waitingOn: "agent",
    });

    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: openSpace.id, enabled: true });

    const waitingRes = await req("/api/items?waitingOn=agent&includeCompleted=false");
    expect(waitingRes.status).toBe(200);
    const waitingBody = (await waitingRes.json()) as { items: Item[]; total: number };
    expect(waitingBody.items.map((i) => i.id)).toEqual([openAgent.id]);
    expect(waitingBody.total).toBe(1);

    const closedRes = await req(`/api/items?spaceId=${closedSpace.id}`);
    expect(closedRes.status).toBe(200);
    const closedBody = (await closedRes.json()) as { items: Item[] };
    expect(closedBody.items.find((i) => i.id === closedAgent.id)).toMatchObject({
      waitingOn: null,
      waitingNote: null,
    });

    const withAgentsViewRes = await req("/api/smart-views/builtin%3Awith_agents/items");
    expect(withAgentsViewRes.status).toBe(200);
    const withAgentsView = (await withAgentsViewRes.json()) as { items: Item[]; total: number };
    expect(withAgentsView.items.map((i) => i.id)).toEqual([openAgent.id]);
    expect(withAgentsView.total).toBe(1);

    const bootRes = await req("/api/bootstrap");
    expect(bootRes.status).toBe(200);
    const bootBody = (await bootRes.json()) as { counts: { waitingOnAgents: number } };
    expect(bootBody.counts.waitingOnAgents).toBe(1);

    // >200 items sorted server-side via sortBy/sortDir on GET /api/smart-views/:id/items
    for (let i = 1; i <= 202; i += 1) {
      core.createItem({
        spaceId: openSpace.id,
        title: `Task ${String(i).padStart(3, "0")}`,
        priority: "high",
        dueAt: "2027-07-01T23:59:59.000Z",
      });
    }
    const earliest = core.createItem({
      spaceId: openSpace.id,
      title: "AAA First due",
      priority: "high",
      dueAt: "2026-12-23T23:59:59.000Z",
    });
    expect(noSpaceAgent.id).toBeTruthy();

    const sortedRes = await req(
      "/api/smart-views/builtin%3Ahigh_priority/items?sortBy=dueAt&sortDir=asc&limit=50&offset=0",
    );
    expect(sortedRes.status).toBe(200);
    const sortedBody = (await sortedRes.json()) as {
      items: Item[];
      total: number;
      hasMore: boolean;
      activeBlockingCounts?: Record<string, number>;
    };
    expect(sortedBody.total).toBe(206);
    expect(sortedBody.hasMore).toBe(true);
    expect(sortedBody.items[0]?.id).toBe(earliest.id);
    expect(sortedBody.activeBlockingCounts).toEqual({});
  });
});
