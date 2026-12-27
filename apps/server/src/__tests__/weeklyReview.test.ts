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
});
