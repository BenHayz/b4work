import { formatItemMention } from "@b4work/contracts/itemMentions";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

describe("Item mentions: HTTP backlinks endpoint, MCP expansion, and instructions", () => {
  let core: B4WorkCore;
  let agent: Agent;

  beforeEach(async () => {
    core = new B4WorkCore(":memory:");
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    await agent.close();
    core.close();
  });

  it("expands legacy task:<prefix> mentions to live titles for agents, reports mentionedIn, and includes mention guidance in instructions", async () => {
    const roof = core.createSpace({ name: "Roof", template: "project" });
    core.setModuleConfig("pages", { spaceId: roof.space.id, enabled: true });

    const quote = core.createItem({
      spaceId: roof.space.id,
      title: "Ask for a second quote",
    });
    const tiles = core.createItem({
      spaceId: roof.space.id,
      title: "Order the tiles",
      description: `First \`task:${quote.id.slice(0, 8)}\`, then these.`,
    });
    core.createItemComment({
      itemId: tiles.id,
      kind: "note",
      body: `Waiting on \`task:${quote.id.slice(0, 8)}\`.`,
    });
    const page = core.createPage({
      spaceId: roof.space.id,
      title: "Meeting with the roofer",
      contentMd: `Follow up on \`task:${quote.id.slice(0, 8)}\` and ${formatItemMention("Old tile name", tiles.id)}.`,
    });

    // 1. Agent instructions explain [Title](b4work://item/<id>)
    expect(agent.client.getInstructions()).toContain("[Title](b4work://item/<id>)");

    // 2. b4work_get_item expands legacy task: in description & comments AND includes mentionedIn
    const readTiles = await agent.use("get_item", { itemId: tiles.id.slice(0, 8) });
    expect(readTiles.description).toBe(
      `First [Ask for a second quote](b4work://item/${quote.id.slice(0, 8)}), then these.`,
    );
    expect(readTiles.comments[0]?.text).toBe(
      `Waiting on [Ask for a second quote](b4work://item/${quote.id.slice(0, 8)}).`,
    );
    expect(readTiles.mentionedIn).toEqual([
      { kind: "page", id: page.id.slice(0, 8), title: "Meeting with the roofer" },
    ]);

    const readQuote = await agent.use("get_item", { itemId: quote.id.slice(0, 8) });
    expect(readQuote.mentionedIn.map((m: { title: string }) => m.title).sort()).toEqual([
      "Meeting with the roofer",
      "Order the tiles",
    ]);

    // 3. b4work_get_page expands legacy task: and refreshes renamed b4work://item/ titles
    const readPage = await agent.use("get_page", { pageId: page.id.slice(0, 8) });
    expect(readPage.text).toBe(
      `Follow up on [Ask for a second quote](b4work://item/${quote.id.slice(0, 8)}) and [Order the tiles](b4work://item/${tiles.id}).`,
    );

    // 4. b4work_list_items with includeDescriptions expands legacy task:
    const listed = await agent.use("list_items", { space: "Roof", includeDescriptions: true });
    const tilesRow = listed.items.find((i: { title: string }) => i.title === "Order the tiles");
    expect(tilesRow?.description).toBe(
      `First [Ask for a second quote](b4work://item/${quote.id.slice(0, 8)}), then these.`,
    );
  });

  it("enforces agent Space isolation on GET /api/items/:id/backlinks and mention title expansion", async () => {
    const publicSpace = core.createSpace({ name: "Roof", template: "project" });
    const privateSpace = core.createSpace({ name: "Private Notes", template: "project" });
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: publicSpace.space.id, enabled: true });
    core.setModuleConfig("agents", { spaceId: privateSpace.space.id, enabled: false });
    core.setModuleConfig("pages", { spaceId: publicSpace.space.id, enabled: true });
    core.setModuleConfig("pages", { spaceId: privateSpace.space.id, enabled: true });

    const secretItem = core.createItem({
      spaceId: privateSpace.space.id,
      title: "Secret payroll numbers",
    });
    const publicItem = core.createItem({
      spaceId: publicSpace.space.id,
      title: "Order the tiles",
      description: `See \`task:${secretItem.id.slice(0, 8)}\`.`,
    });
    core.createPage({
      spaceId: privateSpace.space.id,
      title: "Private meeting",
      contentMd: formatItemMention(publicItem.title, publicItem.id),
    });
    const publicPage = core.createPage({
      spaceId: publicSpace.space.id,
      title: "Roof meeting",
      contentMd: formatItemMention(publicItem.title, publicItem.id),
    });

    const app = createApp(core, {
      authToken: "human-token-1234567890",
      agentToken: "agent-token-1234567890",
    });

    // Human sees both pages in backlinks
    const humanRes = await app.request(`/api/items/${publicItem.id}/backlinks`, {
      headers: { Authorization: "Bearer human-token-1234567890" },
    });
    expect(humanRes.status).toBe(200);
    const humanJson = (await humanRes.json()) as { backlinks: Array<{ title: string }> };
    expect(humanJson.backlinks.map((b) => b.title).sort()).toEqual([
      "Private meeting",
      "Roof meeting",
    ]);

    // Scoped agent ONLY sees the allowed Space's page
    const agentRes = await app.request(`/api/items/${publicItem.id}/backlinks`, {
      headers: { Authorization: "Bearer agent-token-1234567890" },
    });
    expect(agentRes.status).toBe(200);
    const agentJson = (await agentRes.json()) as {
      backlinks: Array<{ id: string; title: string }>;
    };
    expect(agentJson.backlinks.map((b) => b.id)).toEqual([publicPage.id]);

    // And MCP does NOT leak the private Space item's title when expanding legacy task:
    const scopedAgent = await connectAgent(await openDataFile(core));
    try {
      const readPublic = await scopedAgent.use("get_item", { itemId: publicItem.id.slice(0, 8) });
      expect(readPublic.description).not.toContain("Secret payroll numbers");
      expect(readPublic.mentionedIn).toEqual([
        { kind: "page", id: publicPage.id.slice(0, 8), title: "Roof meeting" },
      ]);
    } finally {
      await scopedAgent.close();
    }
  });
});
