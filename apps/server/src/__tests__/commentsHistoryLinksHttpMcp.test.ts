import type { ItemTimelineResponse } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "human-test-token-104";
const AGENT_TOKEN = "agent-test-token-104";

describe("Issue #104 HTTP & MCP: comments pagination, history pagination, comment editing & app-link isolation", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;
  let agent: Agent;

  beforeEach(async () => {
    core = new B4WorkCore(":memory:");
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    await agent.close();
    core.close();
  });

  const req = (token: string, method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  it("pages older comments via MCP b4work_get_item (commentsBefore) and HTTP timeline", async () => {
    const item = core.createItem({ title: "Long conversation" });
    for (let i = 1; i <= 115; i += 1) {
      core.createItemComment({
        itemId: item.id,
        kind: "note",
        body: i === 5 ? "The plumber is called Quimby" : `Message ${i}`,
      });
    }

    // MCP page 1: newest 50 (66..115) with nextCommentsBefore cursor and comment ids
    const p1 = (await agent.use("get_item", { itemId: item.id })) as {
      comments: Array<{ id: string; text: string }>;
      olderCommentsLeftOut?: boolean;
      nextCommentsBefore?: string;
    };
    expect(p1.comments).toHaveLength(50);
    expect(p1.comments[0]?.text).toBe("Message 66");
    expect(p1.comments[49]?.text).toBe("Message 115");
    expect(p1.olderCommentsLeftOut).toBe(true);
    expect(p1.nextCommentsBefore).toBe(p1.comments[0]?.id);

    // MCP page 2: 16..65
    const p2 = (await agent.use("get_item", {
      itemId: item.id,
      commentsBefore: p1.nextCommentsBefore,
    })) as typeof p1;
    expect(p2.comments).toHaveLength(50);
    expect(p2.comments[0]?.text).toBe("Message 16");
    expect(p2.comments[49]?.text).toBe("Message 65");
    expect(p2.olderCommentsLeftOut).toBe(true);
    expect(p2.nextCommentsBefore).toBe(p2.comments[0]?.id);

    // MCP page 3: 1..15 (includes comment #5!)
    const p3 = (await agent.use("get_item", {
      itemId: item.id,
      commentsBefore: p2.nextCommentsBefore,
    })) as typeof p1;
    expect(p3.comments).toHaveLength(15);
    expect(p3.comments[0]?.text).toBe("Message 1");
    expect(p3.comments[4]?.text).toBe("The plumber is called Quimby");
    expect(p3.olderCommentsLeftOut).toBeUndefined();
    expect(p3.nextCommentsBefore).toBeUndefined();

    // HTTP GET /api/items/:id/timeline supports commentsBefore + eventsBefore
    const tl0 = (await (
      await req(HUMAN_TOKEN, "GET", `/api/items/${item.id}/timeline`)
    ).json()) as ItemTimelineResponse;
    expect(tl0.comments).toHaveLength(100);
    expect(tl0.hasMoreComments).toBe(true);
    const tl1 = (await (
      await req(
        HUMAN_TOKEN,
        "GET",
        `/api/items/${item.id}/timeline?commentsBefore=${tl0.comments[0]?.id}&commentLimit=100&eventLimit=0`,
      )
    ).json()) as ItemTimelineResponse;
    expect(tl1.comments).toHaveLength(15);
    expect(tl1.hasMoreComments).toBe(false);
    expect(tl1.comments[4]?.body).toBe("The plumber is called Quimby");
  });

  it("blocks agent tokens from editing comments and from adding app-scheme links", async () => {
    const item = core.createItem({ title: "Repair" });
    const comment = core.createItemComment({
      itemId: item.id,
      kind: "note",
      body: "The plumber comes at 8",
    });

    // Agent token is blocked with 403 on both PATCH REST route and command endpoint
    const agentPatch = await req(
      AGENT_TOKEN,
      "PATCH",
      `/api/items/${item.id}/comments/${comment.id}`,
      { body: "Hijacked" },
    );
    expect(agentPatch.status).toBe(403);

    const agentCmd = await req(AGENT_TOKEN, "POST", "/api/commands/items.update_comment", {
      id: comment.id,
      itemId: item.id,
      body: "Hijacked",
    });
    expect(agentCmd.status).toBe(403);

    // Human can edit via PATCH and gets 409 with latest comment on conflict
    const humanEdit = await req(
      HUMAN_TOKEN,
      "PATCH",
      `/api/items/${item.id}/comments/${comment.id}`,
      {
        body: "The plumber comes at 9",
        expectedBody: "The plumber comes at 8",
        expectedUpdatedAt: comment.updatedAt,
      },
    );
    expect(humanEdit.status).toBe(200);
    const editedPayload = (await humanEdit.json()) as {
      comment: { body: string; editedAt: string | null };
    };
    expect(editedPayload.comment.body).toBe("The plumber comes at 9");
    expect(editedPayload.comment.editedAt).toBeTruthy();

    const staleEdit = await req(
      HUMAN_TOKEN,
      "PATCH",
      `/api/items/${item.id}/comments/${comment.id}`,
      {
        body: "The plumber comes at 10",
        expectedBody: "The plumber comes at 8",
        expectedUpdatedAt: comment.updatedAt,
      },
    );
    expect(staleEdit.status).toBe(409);
    const conflictBody = (await staleEdit.json()) as {
      code: string;
      details?: { comment?: { body: string } };
    };
    expect(conflictBody.code).toBe("CONFLICT");
    expect(conflictBody.details?.comment?.body).toBe("The plumber comes at 9");

    // Human can save message:, obsidian:, notion: links via PATCH /api/items/:id
    const humanLinkRes = await req(HUMAN_TOKEN, "PATCH", `/api/items/${item.id}`, {
      meta: {
        links: [
          { id: "m1", url: "message://%3Cplumber@example.com%3E", title: "Email", kind: "url" },
          { id: "o1", url: "obsidian://open?vault=Home&file=Sink", title: "Note", kind: "doc" },
          { id: "n1", url: "notion://www.notion.so/Sink-123", title: "Spec", kind: "doc" },
        ],
      },
    });
    expect(humanLinkRes.status).toBe(200);

    // Agent cannot add message:, obsidian:, or notion: links via HTTP commands or MCP
    const agentLinkCmd = await req(AGENT_TOKEN, "POST", "/api/commands/items.create", {
      title: "Bad link",
      meta: { links: [{ id: "a1", url: "obsidian://open?vault=X", kind: "doc" }] },
    });
    expect(agentLinkCmd.status).toBeGreaterThanOrEqual(400);

    await expect(
      agent.use("update_item", {
        itemIds: [item.id],
        links: [{ url: "obsidian://open?vault=X" }],
      }),
    ).rejects.toThrow();
  });
});
