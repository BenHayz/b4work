import type { WeeklyReview, WrittenWeeklyPage } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const HUMAN_TOKEN = "weekly-review-human-token-1234567890";
const AGENT_TOKEN = "weekly-review-agent-token-0987654321";

describe("the routes of the weekly review", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", { clock: () => new Date("2026-12-24T12:00:00") });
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

  it("give the review of this week or the last one, scoped for agents", async () => {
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
    expect(await weekOf(await read("?date=2027-01-05&week=last", AGENT_TOKEN))).toEqual([
      "2026-12-28",
      "2027-01-03",
    ]);
    expect((await read("?week=next")).status).toBe(400);
    expect((await read("?date=tomorrow")).status).toBe(400);

    // Closed Spaces never leak into an agent's weekly review
    const open = core.createSpace({ name: "Work", template: "project" }).space;
    const closed = core.createSpace({ name: "Books", template: "life_area" }).space;
    core.setModuleConfig("habits", { spaceId: open.id, enabled: true });
    core.setModuleConfig("habits", { spaceId: closed.id, enabled: true });
    const openItem = core.createItem({ spaceId: open.id, title: "Ship footer" });
    core.updateItem(openItem.id, { completedAt: "2026-12-22T12:00:00" });
    core.logManualFocusSession({ itemId: openItem.id, actualMinutes: 40, dateKey: "2026-12-22" });
    const closedItem = core.createItem({ spaceId: closed.id, title: "Secret chapter" });
    core.updateItem(closedItem.id, { completedAt: "2026-12-22T12:00:00" });
    core.logManualFocusSession({ itemId: closedItem.id, actualMinutes: 60, dateKey: "2026-12-22" });
    const openHabit = core.createHabit({ spaceId: open.id, title: "Review PRs", targetPerWeek: 5 });
    core.logHabit({ habitId: openHabit.id, dateKey: "2026-12-22", completed: true });
    const closedHabit = core.createHabit({ spaceId: closed.id, title: "Secret reading" });
    core.logHabit({ habitId: closedHabit.id, dateKey: "2026-12-22", completed: true });

    core.setModuleConfig("agents", { spaceId: closed.id, enabled: false });

    const agentRes = await read("?week=this", AGENT_TOKEN);
    expect(agentRes.status).toBe(200);
    const agentText = await agentRes.text();
    expect(agentText).not.toContain("Secret chapter");
    expect(agentText).not.toContain("Secret reading");
    expect(agentText).not.toContain("Books");
    const { review: agentReview } = JSON.parse(agentText) as { review: WeeklyReview };
    expect(agentReview.done.total).toMatchObject({ itemsDone: 1, focusMinutes: 40 });
    expect(agentReview.done.habits.map((h) => h.title)).toEqual(["Review PRs"]);
    expect(agentReview.done.spaces.map((s) => s.space?.name)).toEqual(["Work"]);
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
});
