import type { AgentBatchSummary, Proposal } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const PERSON = "a-token-for-people";
const AGENT = "a-token-for-agents";

describe("What the Agents page gets from the server", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    app = createApp(core, { authToken: PERSON, agentToken: AGENT });
  });

  afterEach(() => core.close());

  async function call<T>(token: string, path: string, body?: unknown): Promise<T> {
    const response = await app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-b4work-actor-id": "codex",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.ok, text).toBe(true);
    return JSON.parse(text) as T;
  }

  it("tells people which requests are harmless, but not the agents", async () => {
    const plants = core.createItem({ title: "Water the plants" });
    const ask = (commandId: string, payload: object) =>
      call<{ proposal: Proposal }>(AGENT, "/api/proposals", {
        kind: "command",
        commandId,
        title: "Tidy up",
        payload,
      });
    const { proposal } = await ask("items.update", { id: plants.id, priority: "low" });
    await ask("items.delete", { id: plants.id });

    const forPeople = await call<{ harmlessIds: string[] }>(PERSON, "/api/proposals");
    expect(forPeople.harmlessIds).toEqual([proposal.id]);
    const forAgents = await call<object>(AGENT, "/api/proposals");
    expect(Object.keys(forAgents)).toEqual(["proposals", "diffs"]);
  });

  it("puts everything an agent does into a batch, to list it and undo it", async () => {
    await call(AGENT, "/api/commands/items.create", { title: "Fix the gate" });
    await call(PERSON, "/api/items", { title: "Paint the fence" });
    const { batches } = await call<{ batches: AgentBatchSummary[] }>(
      PERSON,
      "/api/batches?actorType=agent",
    );
    expect(batches).toMatchObject([{ actorId: "codex", eventCount: 1, undoableCount: 1 }]);

    await call(PERSON, `/api/batches/${batches[0]?.batchId}/undo`, {});
    expect(core.listItems().map((item) => item.title)).toEqual(["Paint the fence"]);
  });
});
