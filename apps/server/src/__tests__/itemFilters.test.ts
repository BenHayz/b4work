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
    expect(body.groupCounts?.priority).toEqual({ urgent: 1, high: 1, low: 1 });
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
});
