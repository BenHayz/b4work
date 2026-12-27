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

  it("enforces agent ownership on PATCH /api/items/:id and POST /api/commands/items.update (#61)", async () => {
    const plants = core.createItem({ title: "Water the tomatoes" });
    core.startAgentWork(
      { itemId: plants.id },
      { actor: { type: "agent", id: "claude-code" }, threadId: "chat-a" },
    );

    // Another chat calling POST /api/commands/items.update gets 409 CONFLICT
    const cmdRes = await app.request("/api/commands/items.update", {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT}`,
        "content-type": "application/json",
        "x-b4work-actor-id": "claude-code",
        "x-b4work-thread-id": "chat-b",
      },
      body: JSON.stringify({ id: plants.id, waitingOn: "agent", agentRef: "chat-b" }),
    });
    expect(cmdRes.status).toBe(409);
    expect(await cmdRes.json()).toMatchObject({
      code: "CONFLICT",
      error: expect.stringMatching(/Claude Code has been working on "Water the tomatoes"/),
    });

    // Direct PATCH /api/items/:id with an agent actor header from another chat also gets 409 CONFLICT
    const patchRes = await app.request(`/api/items/${plants.id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${PERSON}`,
        "content-type": "application/json",
        "x-b4work-actor-type": "agent",
        "x-b4work-actor-id": "claude-code",
        "x-b4work-thread-id": "chat-b",
      },
      body: JSON.stringify({ completedAt: core.nowIso() }),
    });
    expect(patchRes.status).toBe(409);
    expect(await patchRes.json()).toMatchObject({
      code: "CONFLICT",
      error: expect.stringMatching(/Start work with takeover: true first/),
    });

    // Same chat calling POST /api/commands/items.update succeeds
    const ownRes = await app.request("/api/commands/items.update", {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT}`,
        "content-type": "application/json",
        "x-b4work-actor-id": "claude-code",
        "x-b4work-thread-id": "chat-a",
      },
      body: JSON.stringify({ id: plants.id, waitingNote: "Almost done" }),
    });
    expect(ownRes.status).toBe(200);
    expect(core.getItem(plants.id)?.waitingNote).toBe("Almost done");
  });
});
