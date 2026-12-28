import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";

const PERSON_TOKEN = "human-token-for-undo-tests-0123456789";
const AGENT_TOKEN = "agent-token-for-undo-tests-0123456789";

describe("HTTP & MCP endpoints for partial batch undo (#260) and non-undoable ⌘Z (#201)", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  const humanHeaders = {
    Authorization: `Bearer ${PERSON_TOKEN}`,
    "Content-Type": "application/json",
  };
  const agentHeaders = {
    Authorization: `Bearer ${AGENT_TOKEN}`,
    "Content-Type": "application/json",
    "X-B4Work-Actor-Id": "codex",
  };

  beforeEach(() => {
    core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 26, 10, 0, 0),
    });
    app = createApp(core, { authToken: PERSON_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => {
    core.close();
  });

  it("previews partial batch undo, executes partial undo + forceDeleteIds over HTTP, and blocks agents from forceDeleteIds", async () => {
    const sp = core.createSpace({ name: "Garden", template: "project" });
    const batchId = "agent-batch-http";
    const untouched = core.createItem(
      { spaceId: sp.space.id, title: "Weed beds" },
      { actor: { type: "agent", id: "codex" }, batchId },
    );
    const edited = core.createItem(
      { spaceId: sp.space.id, title: "Shelf plan" },
      { actor: { type: "agent", id: "codex" }, batchId },
    );
    const modifiedLater = core.createItem({ spaceId: sp.space.id, title: "Clean the cellar" });
    core.updateItem(
      modifiedLater.id,
      { description: "Agent note" },
      { actor: { type: "agent", id: "codex" }, batchId },
    );

    // User writes on Shelf plan and edits Clean the cellar's notes
    core.updateItem(edited.id, { description: "My own measurements" });
    core.updateItem(modifiedLater.id, { description: "Agent note + user note" });

    // GET /api/batches/:id/undo-preview is strictly human-only (403 for scoped agent tokens)
    const agentPreviewRes = await app.request(`/api/batches/${batchId}/undo-preview`, {
      headers: agentHeaders,
    });
    expect(agentPreviewRes.status).toBe(403);

    // GET /api/batches/:id/undo-preview returns exact preview (human-only)
    const previewRes = await app.request(`/api/batches/${batchId}/undo-preview`, {
      headers: humanHeaders,
    });
    expect(previewRes.status).toBe(200);
    const { preview } = (await previewRes.json()) as {
      preview: {
        totalCount: number;
        undoableCount: number;
        skipped: Array<{ id: string; title: string }>;
        keptCreated: Array<{ id: string; title: string; reason: string }>;
      };
    };
    expect(preview.totalCount).toBe(3);
    expect(preview.undoableCount).toBe(1);
    expect(preview.skipped.map((s) => s.title)).toEqual(["Clean the cellar"]);
    expect(preview.keptCreated.map((k) => k.title)).toEqual(["Shelf plan"]);

    // Agent cannot pass forceDeleteIds via HTTP route or via events.undo_batch command
    const agentForceRes = await app.request(`/api/batches/${batchId}/undo`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ forceDeleteIds: [edited.id] }),
    });
    expect(agentForceRes.status).toBe(403);
    const agentCmdForceRes = await app.request("/api/commands/events.undo_batch", {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ batchId, forceDeleteIds: [edited.id] }),
    });
    expect(agentCmdForceRes.status).toBe(403);

    // POST /api/batches/:id/undo performs partial undo (keeps edited creation & changed item)
    const undoRes = await app.request(`/api/batches/${batchId}/undo`, {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(undoRes.status).toBe(200);
    const undoJson = (await undoRes.json()) as {
      undoneCount: number;
      totalCount: number;
      skipped: Array<{ id: string; title: string }>;
      keptCreated: Array<{ id: string; title: string }>;
    };
    expect(undoJson.undoneCount).toBe(1);
    expect(undoJson.totalCount).toBe(3);
    expect(undoJson.skipped.map((s) => s.title)).toEqual(["Clean the cellar"]);
    expect(undoJson.keptCreated.map((k) => k.title)).toEqual(["Shelf plan"]);
    expect(core.getItem(untouched.id)).toBeNull();
    expect(core.getItem(edited.id)).not.toBeNull();

    // Human force-deletes Shelf plan ("Delete it too")
    const forceRes = await app.request(`/api/batches/${batchId}/undo`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ forceDeleteIds: [edited.id] }),
    });
    expect(forceRes.status).toBe(200);
    expect(core.getItem(edited.id)).toBeNull();
  });

  it("reports skipped and keptCreated items cleanly from b4work_undo_batch MCP tool", async () => {
    const sp = core.createSpace({ name: "Workshop", template: "project" });
    const agent = await connectAgent(await openDataFile(core));
    try {
      const a = await agent.use("create_item", { title: "Untouched", space: sp.space.slug });
      const b = await agent.use("create_item", { title: "Shelf plan", space: sp.space.slug });
      // User writes on Shelf plan
      const fullB = core.listItems({ spaceId: sp.space.id }).find((i) => i.title === "Shelf plan");
      expect(fullB).toBeDefined();
      if (!fullB) return;
      core.updateItem(fullB.id, { description: "User notes" });

      const undone = await agent.use("undo_batch");
      expect(undone.undone).toEqual(['Created task "Untouched"']);
      expect(undone.keptCreated).toEqual([
        expect.objectContaining({
          title: "Shelf plan",
          reason: "“Shelf plan” stays, because you have written on it",
        }),
      ]);
      expect(a.id).toBeTruthy();
      expect(b.id).toBeTruthy();
      expect(core.getItem(fullB.id)?.description).toBe("User notes");

      // Single-item creation batch where the user wrote notes (#28): b4work_undo_batch keeps it active
      const shed = await agent.use("create_item", {
        title: "Measure the shed roof",
        space: sp.space.slug,
      });
      const fullShed = core
        .listItems({ spaceId: sp.space.id })
        .find((i) => i.title === "Measure the shed roof");
      expect(fullShed).toBeDefined();
      if (!fullShed) return;
      core.updateItem(fullShed.id, { description: "Check the eaves first" });

      const shedUndo = await agent.use("undo_batch");
      expect(shedUndo.undone ?? []).toEqual([]);
      expect(shedUndo.keptCreated).toEqual([
        expect.objectContaining({
          title: "Measure the shed roof",
          reason: "“Measure the shed roof” stays, because you have written on it",
        }),
      ]);
      expect(shed.id).toBeTruthy();
      expect(core.getItem(fullShed.id)).toMatchObject({
        title: "Measure the shed roof",
        description: "Check the eaves first",
        deletedAt: null,
      });
    } finally {
      await agent.close();
    }
  });

  it("stops POST /api/undo/latest on non-undoable actions and advances via skipEventIds", async () => {
    const item = core.createItem({ title: "Pay the rent", priority: "none" });
    core.updateItem(item.id, { priority: "urgent" });
    const weekly = core.listRoutines().find((r) => r.kind === "weekly_review_page");
    if (!weekly) throw new Error("Expected weekly_review_page routine");
    core.updateRoutine(weekly.id, { enabled: true });

    const firstRes = await app.request("/api/undo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(firstRes.status).toBe(200);
    const { result: first } = (await firstRes.json()) as {
      result: { status: string; eventId: string; summary: string; linkPath: string };
    };
    expect(first.status).toBe("not_undoable");
    expect(first.summary).toBe("“Turned on Weekly review page” can’t be undone with ⌘Z");
    expect(first.linkPath).toBe("/settings/general");
    expect(core.getItem(item.id)?.priority).toBe("urgent");

    const secondRes = await app.request("/api/undo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ skipEventIds: [first.eventId] }),
    });
    expect(secondRes.status).toBe(200);
    const { result: second } = (await secondRes.json()) as {
      result: { status: string; summary: string };
    };
    expect(second.status).toBe("undone");
    expect(core.getItem(item.id)?.priority).toBe("none");
  });
});
