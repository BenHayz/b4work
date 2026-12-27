import type { WeeklyReview, WrittenWeeklyPage } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { filterWeeklyReviewForAgent } from "../agentScope.ts";
import { createApp } from "../app.ts";

const HUMAN_TOKEN = "weekly-review-human-token-1234567890";
const AGENT_TOKEN = "weekly-review-agent-token-0987654321";

describe("the routes of the weekly review", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;
  let now: Date;

  beforeEach(() => {
    now = new Date("2026-12-24T12:00:00");
    core = new B4WorkCore(":memory:", { clock: () => now });
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => core.close());

  const read = (query = "", token = HUMAN_TOKEN) =>
    app.request(`/api/weekly-review${query}`, { headers: { authorization: `Bearer ${token}` } });
  const write = (input: unknown, token = HUMAN_TOKEN) =>
    app.request("/api/weekly-review/page", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(input),
    });

  it("give the review of this week or the last one, to people only", async () => {
    const weekOf = async (response: Response) => {
      expect(response.status).toBe(200);
      const { review } = (await response.json()) as { review: WeeklyReview };
      return [review.from, review.to];
    };
    expect(await weekOf(await read())).toEqual(["2026-12-21", "2026-12-27"]);
    expect(await weekOf(await read("?week=last"))).toEqual(["2026-12-14", "2026-12-20"]);
    expect(await weekOf(await read("?date=2027-01-05&week=last"))).toEqual([
      "2026-12-28",
      "2027-01-03",
    ]);
    expect((await read("?date=2027-01-05&week=last", AGENT_TOKEN)).status).toBe(403);
    expect((await read("?week=next")).status).toBe(400);
    expect((await read("?date=tomorrow")).status).toBe(400);
  });

  it("write the page of a week, but only for people", async () => {
    const response = await write({ week: "last", notes: "A calm week." });
    expect(response.status).toBe(200);
    const { page, outcome } = (await response.json()) as WrittenWeeklyPage;
    expect(outcome).toBe("created");
    expect(page.title).toBe("Weekly review · Dec 14 – 20, 2026");
    expect(page.contentMd).toContain("A calm week.");

    const { review } = (await (await read("?week=last")).json()) as { review: WeeklyReview };
    expect(review.page).toEqual({ id: page.id, title: page.title });
    expect((await write({ notes: "x".repeat(4001) })).status).toBe(400);
    expect((await write({ notes: "By an agent" }, AGENT_TOKEN)).status).toBe(403);
    expect(core.listPages({ kind: "doc" })).toHaveLength(1);
  });

  it("filters later items and untouchedBacklogCount strictly by agent Space access", () => {
    const allowed = core.createSpace({ name: "Website", template: "project" });
    const blocked = core.createSpace({ name: "Private", template: "project" });

    // Create 6 very old Later items in the blocked Space (filling the global top 5!)
    now = new Date("2026-08-01T12:00:00");
    for (let i = 1; i <= 6; i += 1) {
      core.createItem({
        title: `Private later ${i}`,
        spaceId: blocked.space.id,
        waitingOn: "date",
      });
    }
    const blockedBacklog = blocked.statuses.find((s) => s.group === "backlog")?.id;
    core.createItem({
      title: "Private untouched 1",
      spaceId: blocked.space.id,
      statusId: blockedBacklog,
    });
    core.createItem({
      title: "Private untouched 2",
      spaceId: blocked.space.id,
      statusId: blockedBacklog,
    });
    // Also a global (no Space) old Later item
    core.createItem({ title: "Personal later", waitingOn: "date" });

    // Create 2 old Later items on distinct days and 1 untouched Todo item in the allowed Space
    now = new Date("2026-09-14T12:00:00");
    core.createItem({ title: "Website later 1", spaceId: allowed.space.id, waitingOn: "date" });
    now = new Date("2026-09-15T12:00:00");
    core.createItem({ title: "Website later 2", spaceId: allowed.space.id, waitingOn: "date" });
    const allowedTodo = allowed.statuses.find((s) => s.group === "todo")?.id;
    core.createItem({
      title: "Website untouched",
      spaceId: allowed.space.id,
      statusId: allowedTodo,
    });

    // Advance clock 100 days past 2026-09-15
    now = new Date("2026-12-24T12:00:00");

    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: allowed.space.id, enabled: true });

    const fullReview = core.getWeeklyReview();
    expect(fullReview.later.total).toBe(9);
    expect(fullReview.untouchedBacklogCount).toBe(3);

    const scoped = filterWeeklyReviewForAgent(core, fullReview, core.getAgentAccess());
    expect(scoped.later.total).toBe(2);
    expect(scoped.later.items.map(({ item }) => item.title).sort()).toEqual([
      "Website later 1",
      "Website later 2",
    ]);
    expect(scoped.untouchedBacklogCount).toBe(1);

    // Global agents mode with one Space explicitly opted out keeps global + allowed Space
    core.setModuleConfig("agents", { globalMode: "enabled" });
    core.setModuleConfig("agents", { spaceId: blocked.space.id, enabled: false });
    const optedOut = filterWeeklyReviewForAgent(core, fullReview, core.getAgentAccess());
    expect(optedOut.later.total).toBe(3);
    expect(optedOut.later.items.map(({ item }) => item.title)).toEqual([
      "Personal later",
      "Website later 1",
      "Website later 2",
    ]);
    expect(optedOut.untouchedBacklogCount).toBe(1);
  });

  it("supports statusGroup and updatedBefore filters on GET /api/items and builtin:untouched", async () => {
    const allowed = core.createSpace({ name: "Website", template: "project" });
    const blocked = core.createSpace({ name: "Private", template: "project" });
    const allowedTodo = allowed.statuses.find((s) => s.group === "todo")?.id;
    const allowedDoing = allowed.statuses.find((s) => s.group === "in_progress")?.id;
    const blockedBacklog = blocked.statuses.find((s) => s.group === "backlog")?.id;

    now = new Date("2026-09-20T12:00:00");
    core.createItem({ title: "Old todo", spaceId: allowed.space.id, statusId: allowedTodo });
    core.createItem({ title: "Old doing", spaceId: allowed.space.id, statusId: allowedDoing });
    core.createItem({ title: "Old private", spaceId: blocked.space.id, statusId: blockedBacklog });

    now = new Date("2026-12-24T12:00:00");
    core.createItem({ title: "Fresh todo", spaceId: allowed.space.id, statusId: allowedTodo });

    const humanRes = await app.request(
      "/api/items?statusGroup=backlog,todo&waitingOn=none&updatedBefore=2026-09-25&includeCompleted=false",
      { headers: { authorization: `Bearer ${HUMAN_TOKEN}` } },
    );
    expect(humanRes.status).toBe(200);
    const humanBody = (await humanRes.json()) as { items: Array<{ title: string }>; total: number };
    expect(humanBody.total).toBe(2);
    expect(humanBody.items.map((i) => i.title).sort()).toEqual(["Old private", "Old todo"]);

    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: allowed.space.id, enabled: true });

    const agentViewRes = await app.request("/api/smart-views/builtin:untouched/items", {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(agentViewRes.status).toBe(200);
    const agentView = (await agentViewRes.json()) as {
      items: Array<{ title: string }>;
      total: number;
    };
    expect(agentView.total).toBe(1);
    expect(agentView.items.map((i) => i.title)).toEqual(["Old todo"]);
  });
});
