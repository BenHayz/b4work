import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

describe("daily capacity settings HTTP API (#106)", () => {
  let core: B4WorkCore;
  let fetchApp: (path: string, init?: RequestInit) => Promise<Response>;
  const humanToken = "human-test-token-123456";
  const agentToken = "agent-test-token-654321";

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    const app = createApp(core, {
      authToken: humanToken,
      agentToken,
    });
    fetchApp = async (path, init) => {
      const res = await app.fetch(new Request(`http://127.0.0.1:4311${path}`, init));
      return res;
    };
  });

  afterEach(() => {
    core.close();
  });

  it("lets humans read, update, and clear dailyCapacityMinutes while refusing agents", async () => {
    const humanHeaders = {
      authorization: `Bearer ${humanToken}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${agentToken}`,
      "content-type": "application/json",
    };

    const initial = await fetchApp("/api/settings/daily-capacity", { headers: humanHeaders });
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ dailyCapacityMinutes: null });

    const updated = await fetchApp("/api/settings/daily-capacity", {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({ dailyCapacityMinutes: 360 }),
    });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toEqual({ dailyCapacityMinutes: 360 });

    const bootstrap = await fetchApp("/api/bootstrap?date=2026-12-22", { headers: humanHeaders });
    expect(bootstrap.status).toBe(200);
    const bootstrapBody = (await bootstrap.json()) as { dailyCapacityMinutes?: number | null };
    expect(bootstrapBody.dailyCapacityMinutes).toBe(360);

    // Invalid bounds return 400
    const bad = await fetchApp("/api/settings/daily-capacity", {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({ dailyCapacityMinutes: 2000 }),
    });
    expect(bad.status).toBe(400);

    // Scoped agent token is refused with 403
    const agentWrite = await fetchApp("/api/settings/daily-capacity", {
      method: "PUT",
      headers: agentHeaders,
      body: JSON.stringify({ dailyCapacityMinutes: 120 }),
    });
    expect(agentWrite.status).toBe(403);

    // Clearing back to null works
    const cleared = await fetchApp("/api/settings/daily-capacity", {
      method: "PUT",
      headers: humanHeaders,
      body: JSON.stringify({ dailyCapacityMinutes: null }),
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ dailyCapacityMinutes: null });
  });
});
