import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runAddCommand } from "../cli-commands.ts";
import { runSpaceCommand } from "../cli-space.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "human-test-token-1234567890";
const AGENT_TOKEN = "agent-test-token-1234567890";
const TODAY = "2026-12-28";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-space-archive-cli-"));
  tempDirs.push(dir);
  return join(dir, "state.sqlite");
}

function captureIo() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (text: string) => {
        out += text;
      },
      stderr: (text: string) => {
        err += text;
      },
    },
    get stdout() {
      return out;
    },
    get stderr() {
      return err;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Server, MCP, and CLI Space archiving and ordering (#59)", () => {
  it("keeps MCP briefing, search, completed lists, proposals, and closed-Space isolation consistent for archived Spaces", async () => {
    const core = new B4WorkCore(":memory:", { clock: () => new Date(`${TODAY}T14:00:00.000Z`) });
    core.setModuleConfig("pages", { globalMode: "enabled" });
    core.setModuleConfig("agents", { globalMode: "enabled" });
    core.setModuleConfig("metrics", { globalMode: "enabled" });
    const garden = core.createSpace({ name: "Garden", template: "project" });
    const kitchen = core.createSpace({ name: "Kitchen renovation", template: "project" });
    const secret = core.createSpace({ name: "Secret diary", template: "project" });
    core.setModuleConfig("agents", { spaceId: secret.space.id, enabled: false });

    const doneKitchen = core.createItem({
      spaceId: kitchen.space.id,
      title: "Paint the ceiling",
    });
    core.updateItem(doneKitchen.id, { completedAt: `${TODAY}T10:00:00.000Z` });
    const openKitchen = core.createItem({
      spaceId: kitchen.space.id,
      title: "Return spare brushes",
      scheduledFor: TODAY,
      waitingOn: "me",
    });
    core.createPage({
      spaceId: kitchen.space.id,
      title: "Ceiling paint notes",
      contentMd: "Two coats of matte white.",
    });

    const doneSecret = core.createItem({
      spaceId: secret.space.id,
      title: "Secret ceiling note",
    });
    core.updateItem(doneSecret.id, { completedAt: `${TODAY}T10:30:00.000Z` });
    expect(doneSecret.id).toBeTruthy();

    core.updateSpace(kitchen.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });
    core.updateSpace(secret.space.id, { archivedAt: `${TODAY}T12:00:00.000Z` });

    const agent = await connectAgent(await openDataFile(core));
    try {
      // Briefing omits archived Spaces from active `spaces`, lists accessible ones under `archivedSpaces`,
      // excludes active clutter, and never leaks closed archived Spaces
      const briefing = await agent.use("get_briefing", { week: "this" });
      expect((briefing.spaces as Array<{ name: string }>).map((s) => s.name)).toEqual(["Garden"]);
      expect(briefing.archivedSpaces).toEqual(["Kitchen renovation"]);
      expect(briefing.waitingForUser ?? []).toEqual([]);
      expect(briefing.today ?? []).toEqual([]);
      expect(briefing.weeklyReview.total.itemsDone).toBe(1);
      expect(briefing.weeklyReview.bySpace).toContainEqual(
        expect.objectContaining({ space: "Kitchen renovation", itemsDone: 1 }),
      );

      // Search finds accessible archived Space items & pages (marked spaceArchived), hides on onlyOpen,
      // and NEVER leaks closed archived Space items
      const hits = await agent.use("search", { query: "ceiling" });
      expect(hits.results.map((r: { title: string }) => r.title)).toEqual(
        expect.arrayContaining(["Paint the ceiling", "Ceiling paint notes"]),
      );
      expect(hits.results.map((r: { title: string }) => r.title)).not.toContain(
        "Secret ceiling note",
      );
      for (const hit of hits.results) {
        expect(hit.spaceArchived).toBe(true);
      }

      const openOnly = await agent.use("search", { query: "brushes", onlyOpen: true });
      expect(openOnly.found).toBe(0);

      // list_items excludes archived Space open items by default, includes them for completedFrom/To
      const activeItems = await agent.use("list_items", {});
      expect(activeItems.total).toBe(0);
      expect(((activeItems.items ?? []) as Array<{ id: string }>).map((i) => i.id)).not.toContain(
        openKitchen.id.slice(0, 8),
      );
      const completed = await agent.use("list_items", {
        completedFrom: TODAY,
        completedTo: TODAY,
      });
      expect(completed.items.map((i: { id: string }) => i.id)).toContain(
        doneKitchen.id.slice(0, 8),
      );

      // get_space_context works on accessible archived Space and reports archived: true,
      // while closed archived Space refuses cleanly without leaking archive state
      const ctx = await agent.use("get_space_context", { space: "Kitchen renovation" });
      expect(ctx.archived).toBe(true);
      await expect(agent.use("get_space_context", { space: "Secret diary" })).rejects.toThrow(
        /There is no Space called "Secret diary" that agents can use/i,
      );

      // Proposing to archive Garden requires human approval
      const proposal = await agent.use("propose_action", {
        action: "update_space",
        input: { space: "Garden", archived: true },
        title: "Archive Garden",
      });
      expect(proposal.status).toBe("waiting");
      expect(core.getSpace(garden.space.id)?.archivedAt).toBeNull();
    } finally {
      await agent.close();
      core.close();
    }
  });

  it("exposes human-only /api/spaces/reorder and supports ?archived=false|true filtering", async () => {
    const core = new B4WorkCore(":memory:", { clock: () => new Date(`${TODAY}T14:00:00.000Z`) });
    core.setModuleConfig("pages", { globalMode: "enabled" });
    core.setModuleConfig("agents", { globalMode: "enabled" });
    core.setModuleConfig("metrics", { globalMode: "enabled" });
    const a = core.createSpace({ name: "Alpha" });
    const b = core.createSpace({ name: "Beta" });
    const app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    const humanHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${AGENT_TOKEN}`,
      "content-type": "application/json",
    };
    try {
      // Agent token cannot call /api/spaces/reorder
      const agentReorder = await app.request("/api/spaces/reorder", {
        method: "POST",
        headers: agentHeaders,
        body: JSON.stringify({ spaceIds: [b.space.id, a.space.id] }),
      });
      expect(agentReorder.status).toBe(403);

      // Human reorder works and updates /api/spaces order
      const reorderRes = await app.request("/api/spaces/reorder", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ spaceIds: [b.space.id, a.space.id], movedSpaceId: b.space.id }),
      });
      expect(reorderRes.status).toBe(200);

      // Archive Alpha and verify ?archived=false and ?archived=true
      const archRes = await app.request(`/api/spaces/${a.space.id}`, {
        method: "PATCH",
        headers: humanHeaders,
        body: JSON.stringify({ archivedAt: `${TODAY}T15:00:00.000Z` }),
      });
      expect(archRes.status).toBe(200);

      const activeOnly = (await (
        await app.request("/api/spaces?archived=false", { headers: humanHeaders })
      ).json()) as { spaces: Array<{ space: { name: string } }> };
      expect(activeOnly.spaces.map((s) => s.space.name)).toEqual(["Beta"]);

      const archivedOnly = (await (
        await app.request("/api/spaces?archived=true", { headers: humanHeaders })
      ).json()) as { spaces: Array<{ space: { name: string } }> };
      expect(archivedOnly.spaces.map((s) => s.space.name)).toEqual(["Alpha"]);
    } finally {
      core.close();
    }
  });

  it("supports b4work space --archive/--unarchive and blocks adding to archived Spaces in CLI", async () => {
    const dbPath = makeTempDb();
    const seed = new B4WorkCore(dbPath, { allowMigrate: true });
    seed.setModuleConfig("pages", { globalMode: "enabled" });
    seed.createSpace({ name: "Kitchen", template: "project" });
    seed.createSpace({ name: "Garden", template: "project" });
    seed.close();

    // Archive Kitchen via CLI
    const ioArch = captureIo();
    const archCode = await runSpaceCommand({
      dbPath,
      explicitDbFlag: true,
      space: "Kitchen",
      archive: true,
      io: ioArch.io,
    });
    expect(archCode).toBe(0);
    expect(ioArch.stdout).toContain('Archived the Space "Kitchen"');

    // `b4work space Kitchen` still opens and marks it (archived)
    const ioView = captureIo();
    const viewCode = await runSpaceCommand({
      dbPath,
      explicitDbFlag: true,
      space: "Kitchen",
      io: ioView.io,
    });
    expect(viewCode).toBe(0);
    expect(ioView.stdout).toContain("Kitchen (archived)");

    // `b4work add ... --space Kitchen` refuses cleanly while archived
    const ioAdd = captureIo();
    const addCode = await runAddCommand({
      dbPath,
      explicitDbFlag: true,
      rawText: "Buy paint",
      spaceFlag: "Kitchen",
      io: ioAdd.io,
    });
    expect(addCode).toBe(1);
    expect(ioAdd.stderr).toContain('The Space "Kitchen" is archived. Unarchive it first.');

    // Unarchive Kitchen via CLI
    const ioUnarch = captureIo();
    const unarchCode = await runSpaceCommand({
      dbPath,
      explicitDbFlag: true,
      space: "Kitchen",
      unarchive: true,
      io: ioUnarch.io,
    });
    expect(unarchCode).toBe(0);
    expect(ioUnarch.stdout).toContain('Unarchived the Space "Kitchen"');
  });
});
