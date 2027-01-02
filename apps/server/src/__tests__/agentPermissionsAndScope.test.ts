import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_FIRST_SPACE_ACCESS_MESSAGE } from "@b4work/contracts";
import { addFile, B4WorkCore, CommandRegistry } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { connectToDaemon } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "perm-scope-human-token-1234567890";
const AGENT_TOKEN = "perm-scope-agent-token-0987654321";
const BASE_URL = "http://127.0.0.1:1";
const TODAY = "2026-12-28";

describe("per-Space agent permission tiers (#117) and partial-workspace notices (#62)", () => {
  let tempDir: string;
  let filesDir: string;
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  const openAgents: Agent[] = [];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "b4work-perm-scope-"));
    filesDir = join(tempDir, "files");
    core = new B4WorkCore(":memory:", {
      filesDir,
      clock: () => new Date(2026, 11, 28, 12, 0, 0),
    });
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(rawUrl);
        return app.request(`${url.pathname}${url.search}`, init);
      });
  });

  afterEach(async () => {
    for (const agent of openAgents.splice(0)) {
      await agent.close();
    }
    fetchSpy.mockRestore();
    core.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function spawnAgent(name = "claude-code") {
    const api = connectToDaemon(BASE_URL, AGENT_TOKEN);
    const agent = await connectAgent(api, { name, filesDir });
    openAgents.push(agent);
    return agent;
  }

  function approveProposal(proposalId: string) {
    const registry = new CommandRegistry(core);
    return core.approveProposal(proposalId, (p, opts) =>
      registry.execute(p.commandId, p.payload, opts),
    );
  }

  describe("three-tier agent permissions & ask-first mode (#117)", () => {
    it("preserves upgrade defaults and separates global per_space from global ask", () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      const health = core.createSpace({ name: "Health", template: "project" }).space;

      // Default enabled with empty settings = "change"
      let access = core.getAgentAccess();
      expect(access.globalLevel).toBe("change");
      expect(access.accessLevelFor(workshop.id)).toBe("change");
      expect(access.requiresApprovalFor(workshop.id)).toBe(false);

      // Global ask-first applies everywhere unless overridden per Space
      core.setModuleConfig("agents", { globalMode: "enabled", settings: { access: "ask" } });
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.setModuleConfig("agents", { spaceId: health.id, enabled: false });
      access = core.getAgentAccess();
      expect(access.globalLevel).toBe("ask");
      expect(access.accessLevelFor(null)).toBe("ask");
      expect(access.accessLevelFor(workshop.id)).toBe("change");
      expect(access.accessLevelFor(health.id)).toBe("none");

      // Switching global mode to per_space must NOT inherit stale global "ask" into an enabled Space
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: health.id, enabled: true });
      access = core.getAgentAccess();
      expect(access.allowsGlobal).toBe(false);
      expect(access.accessLevelFor(health.id)).toBe("change");
    });

    it("enforces global ask-first again after resetting a Space override from change back to default", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      core.setModuleConfig("agents", { globalMode: "enabled", settings: { access: "ask" } });
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "change" },
      });

      const agent = await spawnAgent("codex");
      const direct = await agent.use("create_item", { space: "Workshop", title: "Direct change" });
      expect(direct.title).toBe("Direct change");

      // Reset Workshop back to inherit global "ask" (enabled: null)
      core.setModuleConfig("agents", { spaceId: workshop.id, enabled: null });
      expect(core.getAgentAccess().accessLevelFor(workshop.id)).toBe("ask");

      const queued = await agent.use("create_item", {
        space: "Workshop",
        title: "Must wait for approval",
      });
      expect(queued).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.listItems({ spaceId: workshop.id }).map((i) => i.title)).toEqual([
        "Direct change",
      ]);
    });

    it("transparently turns writes into proposals in ask-first Spaces while keeping reads, comments, and work handoffs free", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      const openSpace = core.createSpace({ name: "Garden", template: "project" }).space;
      core.setModuleConfig("habits", { globalMode: "enabled" });
      core.setModuleConfig("habits", { spaceId: workshop.id, enabled: true });
      core.setModuleConfig("pages", { globalMode: "enabled" });
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "ask" },
      });
      const existing = core.createItem({ spaceId: workshop.id, title: "Order parts" });
      core.createHabit({ spaceId: workshop.id, title: "Clean bench", targetPerWeek: 5 });

      const agent = await spawnAgent("codex");

      // Space context and start_work tell the agent changes wait for the user
      const askCtx = await agent.use("get_space_context", { space: "Workshop" });
      expect(askCtx.access).toBe(ASK_FIRST_SPACE_ACCESS_MESSAGE);
      const openCtx = await agent.use("get_space_context", { space: "Garden" });
      expect(openCtx.access).toBeUndefined();

      // Free actions: start_work, add_comment, ask_human, finish_work (needsReview: true)
      const started = await agent.use("start_work", {
        itemId: existing.id,
        note: "Looking into it",
      });
      expect(started.access).toBe(ASK_FIRST_SPACE_ACCESS_MESSAGE);
      expect(started.batchId).toBeTruthy();

      const commented = await agent.use("add_comment", {
        itemId: existing.id,
        text: "Found the part number.",
      });
      expect(commented.added).toBe(true);

      const asked = await agent.use("ask_human", {
        itemId: existing.id,
        question: "Order steel or brass?",
      });
      expect(asked.waitingOn).toBe("user");

      const handedIn = await agent.use("finish_work", {
        itemId: existing.id,
        summary: "Drafted the order list",
      });
      expect(handedIn.waitingOn).toBe("user");
      expect(core.listProposals({ status: "pending" })).toHaveLength(0);

      // Write tools transparently become pending proposals
      const created = await agent.use("create_item", { space: "Workshop", title: "Buy screws" });
      expect(created).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.listItems({ spaceId: workshop.id })).toHaveLength(1);

      const updated = await agent.use("update_item", {
        itemIds: [existing.id],
        priority: "high",
      });
      expect(updated).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.getItem(existing.id)?.priority).toBe("none");

      const paged = await agent.use("write_page", {
        space: "Workshop",
        title: "Suppliers",
        text: "Local hardware store",
      });
      expect(paged).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.listPages({ spaceId: workshop.id })).toHaveLength(0);

      const ticked = await agent.use("log_habit", {
        habitId: "Clean bench",
        space: "Workshop",
        date: TODAY,
        done: true,
      });
      expect(ticked).toMatchObject({ status: "waiting", message: "Waits for approval." });

      // Closing an item directly (needsReview: false) also waits for approval in ask-first mode
      const closed = await agent.use("finish_work", {
        itemId: existing.id,
        summary: "Done without review",
        needsReview: false,
      });
      expect(closed).toMatchObject({ status: "waiting", message: "Waits for approval." });

      const pending = core.listProposals({ status: "pending" });
      expect(pending.map((p) => p.commandId).sort()).toEqual([
        "agents.finish_work",
        "habits.log",
        "items.create",
        "items.update",
        "pages.create",
      ]);

      // Approving one applies the change cleanly
      const createProp = pending.find((p) => p.commandId === "items.create");
      if (!createProp) throw new Error("Expected items.create proposal");
      approveProposal(createProp.id);
      expect(core.listItems({ spaceId: workshop.id }).map((i) => i.title)).toContain("Buy screws");

      // Normal "change" Space still executes directly
      const directGarden = await agent.use("create_item", {
        space: "Garden",
        title: "Plant bulbs",
      });
      expect(directGarden.title).toBe("Plant bulbs");
      expect(directGarden.batchId).toBeTruthy();
      expect(openSpace.id).toBeTruthy();
    });

    it("honors Standing Orders in ask-first Spaces and rejects the 6 removed dead commands", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      core.setModuleConfig("habits", { globalMode: "enabled" });
      core.setModuleConfig("habits", { spaceId: workshop.id, enabled: true });
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "ask" },
      });
      core.createHabit({ spaceId: workshop.id, title: "Stretch", targetPerWeek: 5 });

      // Dead standing order commands are rejected
      for (const dead of [
        "intake.capture",
        "intake.triage",
        "today.schedule_item",
        "today.rollover",
        "agents.ask_human",
        "agents.finish_work",
      ]) {
        expect(() =>
          core.createStandingOrder({
            name: `Dead ${dead}`,
            commandId: dead as never,
            spaceId: null,
            maxPerHour: 10,
            enabled: true,
          }),
        ).toThrow();
      }

      // Standing orders for items.create and habits.log auto-approve direct calls in an ask-first Space
      core.createStandingOrder({
        name: "Agents may add items in Workshop without asking",
        commandId: "items.create",
        spaceId: workshop.id,
        maxPerHour: 10,
        enabled: true,
      });
      core.createStandingOrder({
        name: "Agents may check off habits in Workshop without asking",
        commandId: "habits.log",
        spaceId: workshop.id,
        maxPerHour: 10,
        enabled: true,
      });

      const agent = await spawnAgent("codex");

      const item = await agent.use("create_item", { space: "Workshop", title: "Auto item" });
      expect(item.title).toBe("Auto item");
      expect(item.batchId).toBeTruthy();
      expect(core.listItems({ spaceId: workshop.id }).map((i) => i.title)).toContain("Auto item");

      const ticked = await agent.use("log_habit", {
        habitId: "Stretch",
        space: "Workshop",
        date: TODAY,
        done: true,
      });
      expect(ticked.done).toBe(true);
      expect(ticked.batchId).toBeTruthy();

      // Undo works on auto-approved direct writes
      const undone = await agent.use("undo_batch", { batchId: ticked.batchId });
      expect(undone.undone.length).toBeGreaterThan(0);

      // Pages without a standing order still wait for approval
      const page = await agent.use("write_page", {
        space: "Workshop",
        title: "Needs OK",
        text: "Hello",
      });
      expect(page).toMatchObject({ status: "waiting" });
    });

    it("gates ask_human item creation/priority/links and finish_work links behind proposals in ask-first Spaces (#284 [3f5dcb47])", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "ask" },
      });
      const existing = core.createItem({ spaceId: workshop.id, title: "Order parts" });
      const agent = await spawnAgent("codex");

      // Plain ask_human on an existing item (no priority, no links) remains ask-free
      const plainAsk = await agent.use("ask_human", {
        itemId: existing.id,
        question: "Steel or brass?",
      });
      expect(plainAsk.waitingOn).toBe("user");

      // Plain finish_work for review (no links) remains ask-free
      const plainFinish = await agent.use("finish_work", {
        itemId: existing.id,
        summary: "Drafted the spec",
      });
      expect(plainFinish.waitingOn).toBe("user");
      expect(core.listProposals({ status: "pending" })).toHaveLength(0);

      // 1. ask_human omitting itemId (creating a new item) waits for approval
      const newItemAsk = await agent.use("ask_human", {
        space: "Workshop",
        title: "Confirm vendor quote",
        question: "Should we approve $400?",
      });
      expect(newItemAsk).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.listItems({ spaceId: workshop.id })).toHaveLength(1);

      // 2. ask_human setting priority waits for approval
      const priorityAsk = await agent.use("ask_human", {
        itemId: existing.id,
        priority: "urgent",
        question: "Expedite shipping?",
      });
      expect(priorityAsk).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.getItem(existing.id)?.priority).toBe("none");

      // 3. ask_human attaching links waits for approval
      const linkAsk = await agent.use("ask_human", {
        itemId: existing.id,
        question: "Check this vendor page?",
        links: [{ url: "https://example.com/vendor", title: "Vendor" }],
      });
      expect(linkAsk).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.getItem(existing.id)?.meta.links).toBeUndefined();

      // 4. finish_work attaching links (even with needsReview: true) waits for approval
      const linkFinish = await agent.use("finish_work", {
        itemId: existing.id,
        summary: "Opened PR for review",
        needsReview: true,
        links: [{ url: "https://github.com/acme/shop/pull/42", title: "PR #42" }],
      });
      expect(linkFinish).toMatchObject({ status: "waiting", message: "Waits for approval." });
      expect(core.getItem(existing.id)?.meta.links).toBeUndefined();

      const pending = core.listProposals({ status: "pending" });
      expect(pending).toHaveLength(4);
      expect(pending.map((p) => p.title)).toContain('Ask: "Confirm vendor quote"');
      expect(pending.map((p) => p.title)).toContain('Ask about "Order parts"');
    });

    it("lets humans disable, move, and delete Standing Orders over HTTP after Agents is off (#284 [16570fd7])", async () => {
      const spaceOff = core.createSpace({ name: "Paused", template: "project" }).space;
      const spaceOn = core.createSpace({ name: "Open", template: "project" }).space;
      const orderA = core.createStandingOrder({
        name: "Allow creates",
        commandId: "items.create",
        spaceId: spaceOff.id,
        maxPerHour: 10,
        enabled: true,
      });
      const orderB = core.createStandingOrder({
        name: "Allow updates",
        commandId: "items.update",
        spaceId: spaceOff.id,
        maxPerHour: 10,
        enabled: true,
      });

      core.setModuleConfig("agents", { spaceId: spaceOff.id, enabled: false });

      const headers = {
        authorization: `Bearer ${HUMAN_TOKEN}`,
        "content-type": "application/json",
      };

      const disableRes = await app.request(`/api/standing-orders/${orderA.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);
      expect(core.getStandingOrder(orderA.id)?.enabled).toBe(false);

      const reenableRes = await app.request(`/api/standing-orders/${orderA.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: true }),
      });
      expect(reenableRes.status).toBe(403);

      const moveRes = await app.request(`/api/standing-orders/${orderB.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ spaceId: spaceOn.id }),
      });
      expect(moveRes.status).toBe(200);
      expect(core.getStandingOrder(orderB.id)?.spaceId).toBe(spaceOn.id);

      const deleteRes = await app.request(`/api/standing-orders/${orderA.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${HUMAN_TOKEN}` },
      });
      expect(deleteRes.status).toBe(200);
      expect(core.getStandingOrder(orderA.id)).toBeNull();
    });
  });

  describe("direct multi-day habit ticking, batch bulk limits, and uniform batch summaries (#117)", () => {
    it("lets agents tick habits directly for one or multiple days with Undo and summarizes clearly", async () => {
      const health = core.createSpace({ name: "Health", template: "habits" }).space;
      core.setModuleConfig("habits", { globalMode: "enabled" });
      core.createHabit({ spaceId: health.id, title: "Stretch", targetPerWeek: 5 });

      const agent = await spawnAgent("claude-code");

      // Multi-day direct tick
      const multi = await agent.use("log_habit", {
        habitId: "Stretch",
        dates: ["2026-12-26", "2026-12-27", "2026-12-28"],
        done: true,
        note: "15 minutes",
      });
      expect(multi.dates).toEqual(["2026-12-26", "2026-12-27", "2026-12-28"]);
      expect(multi.done).toBe(true);
      expect(multi.batchId).toBeTruthy();

      // Batch summary names the habit and day count
      const batches = core.listBatches({ actorType: "agent" });
      expect(batches[0]?.summary).toBe('Checked off "Stretch" for 3 days');

      // Undo reverses all 3 days in one go
      await agent.use("undo_batch", { batchId: multi.batchId });
      const afterUndo = await agent.use("list_habits", {
        space: "Health",
        from: "2026-12-26",
        to: "2026-12-28",
      });
      expect(afterUndo.habits[0].doneInRange).toBe(0);

      // Multi-day proposal also works cleanly in one request
      const prop = await agent.use("propose_action", {
        action: "log_habit",
        input: {
          habitId: "Stretch",
          dates: ["2026-12-26", "2026-12-27"],
          done: true,
        },
        title: "Tick Stretch for weekend",
      });
      expect(prop.status).toBe("waiting");
      const [pending] = core.listProposals({ status: "pending" });
      if (!pending) throw new Error("Expected pending habit proposal");
      const diffs = core.computeProposalDiffs([pending]);
      expect(diffs[pending.id]?.fields.find((f) => f.field === "dateKeys")?.after).toBe(
        "2026-12-26, 2026-12-27",
      );
    });

    it("enforces the 25-item direct update limit across consecutive calls in the same batch", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      const items = Array.from({ length: 45 }, (_, i) =>
        core.createItem({ spaceId: workshop.id, title: `Order part ${i + 1}` }),
      );

      const agent = await spawnAgent("claude-code");

      // First call of 20 items succeeds
      const first = await agent.use("update_item", {
        itemIds: items.slice(0, 20).map((i) => i.id),
        archived: true,
      });
      expect(first.updated).toBe(20);

      // Second call of 20 items in the same chat batch (40 total > 25) is refused
      const refused = await agent.fail("update_item", {
        itemIds: items.slice(20, 40).map((i) => i.id),
        archived: true,
      });
      expect(refused).toContain("at most 25 items");
      expect(refused).toContain("b4work_propose_action");

      // The second 20 items remained unarchived
      for (const item of items.slice(20, 40)) {
        expect(core.getItem(item.id)?.archivedAt).toBeNull();
      }
    });

    it("summarizes uniform agent batches by action and Space instead of (+N more)", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      const items = Array.from({ length: 60 }, (_, i) =>
        core.createItem({ spaceId: workshop.id, title: `Order part ${i + 1}` }),
      );

      const agent = await spawnAgent("claude-code");
      const prop = await agent.use("propose_action", {
        action: "update_item",
        input: { itemIds: items.map((i) => i.id), archived: true },
        title: "Archive all 60 workshop items",
      });
      expect(prop.status).toBe("waiting");
      const [pending] = core.listProposals({ status: "pending" });
      if (!pending) throw new Error("Expected pending bulk archive proposal");
      approveProposal(pending.id);

      const batches = core.listBatches({ actorType: "agent" });
      expect(batches[0]?.summary).toBe("Archived 60 items in Workshop");

      // Direct finishing batch also summarizes cleanly
      const more = Array.from({ length: 4 }, (_, i) =>
        core.createItem({ spaceId: workshop.id, title: `Check ${i + 1}` }),
      );
      await agent.use("update_item", {
        itemIds: more.map((i) => i.id),
        status: "done",
      });
      const updatedBatches = core.listBatches({ actorType: "agent" });
      expect(updatedBatches[0]?.summary).toBe("Finished 4 items in Workshop");
    });
  });

  describe("partial-workspace notices, honest refusals, and closed-Space leaks (#62)", () => {
    it("tells agents when they see only part of the workspace without leaking closed Space names and closes blocker/file leaks", async () => {
      core.setModuleConfig("pages", { globalMode: "enabled" });
      core.setModuleConfig("intake", { globalMode: "enabled" });
      const garden = core.createSpace({ name: "Garden", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "project" }).space;

      // Save two files: one referenced in Garden, one referenced ONLY in Books
      const gardenFile = addFile(core, {
        name: "garden-plan.txt",
        content: new TextEncoder().encode("Tulip beds"),
      });
      const booksFile = addFile(core, {
        name: "secret-draft.txt",
        content: new TextEncoder().encode("Unpublished chapter"),
      });

      const bookBlocker = core.createItem({
        spaceId: books.id,
        title: "Zebra cover",
        description: `Draft: [secret-draft.txt](${booksFile.address})`,
      });
      const bookPage = core.createPage({
        spaceId: books.id,
        title: "Reading list",
        contentMd: "Private notes",
      });
      const gardenTask = core.createItem({
        spaceId: garden.id,
        title: "Tulip bulbs",
        description: `Plan: [garden-plan.txt](${gardenFile.address})`,
        blockedByIds: [bookBlocker.id],
      });
      core.createItem({ spaceId: null, type: "intake", title: "Buy milk" });
      core.upsertDailyLog({ dateKey: TODAY, contentMd: "Morning thoughts" });

      // Restrict Agents to Per Space with only Garden open
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: garden.id, enabled: true });

      const agent = await spawnAgent("claude-code");

      // 1. Instructions say the agent sees only part of the workspace and never mention "Books"
      const instructions = agent.client.getInstructions() ?? "";
      expect(instructions).toContain("only part of this workspace");
      expect(instructions).toContain("not outside of Spaces");
      expect(instructions).not.toContain("Books");

      // 2. Briefing includes visibility note and never leaks "Books"
      const briefing = await agent.use("get_briefing");
      expect(briefing.visibility).toContain("only part of this workspace");
      expect(briefing.visibility).toContain("2 Spaces");
      expect(briefing.visibility).toContain("outside of Spaces");
      expect(JSON.stringify(briefing)).not.toContain("Books");

      // 3. Prompts needing closed scopes ("triage_intake") are omitted
      const { prompts } = await agent.client.listPrompts();
      expect(prompts.map((p) => p.name)).not.toContain("triage_intake");
      const weekly = await agent.client.getPrompt({ name: "weekly_review" });
      const weeklyText = weekly.messages
        .map((m) => (m.content as { text: string }).text)
        .join("\n");
      expect(weeklyText).toContain("open Spaces");

      // 4. Honest refusals for Intake, daily log, hidden IDs, and unknown Space names
      expect(await agent.fail("list_items", { intake: true })).toContain(
        "Agents are only turned on in chosen Spaces, not outside of Spaces.",
      );
      expect(await agent.fail("get_page", { dailyLog: TODAY })).toContain(
        "Agents are only turned on in chosen Spaces, not outside of Spaces.",
      );

      const hiddenItemErr = await agent.fail("get_item", { itemId: bookBlocker.id.slice(0, 8) });
      expect(hiddenItemErr).toBe(
        `Error: There is no item with the ID ${bookBlocker.id.slice(0, 8)}.`,
      );
      expect(hiddenItemErr).not.toContain("Books");
      expect(hiddenItemErr).not.toContain("Zebra cover");

      const hiddenPageErr = await agent.fail("get_page", { pageId: bookPage.id.slice(0, 8) });
      expect(hiddenPageErr).toBe(`Error: There is no page with the ID ${bookPage.id.slice(0, 8)}.`);
      expect(hiddenPageErr).not.toContain("Books");
      expect(hiddenPageErr).not.toContain("Reading list");

      const missingSpaceErr = await agent.fail("get_space_context", { space: "Missing" });
      expect(missingSpaceErr).toContain('There is no Space called "Missing" that agents can use.');
      expect(missingSpaceErr).not.toContain("Books");

      // 5. Leak 1 closed: closed-Space blocker is indicated without naming title or ID
      const itemDetail = await agent.use("get_item", { itemId: gardenTask.id });
      expect(itemDetail.blockedByHiddenItems).toBe("Blocked by an item that agents can't see");
      expect(JSON.stringify(itemDetail)).not.toContain("Zebra cover");
      expect(JSON.stringify(itemDetail)).not.toContain(bookBlocker.id.slice(0, 8));

      const startErr = await agent.fail("start_work", { itemId: gardenTask.id });
      expect(startErr).toContain("an item that agents can't see");
      expect(startErr).not.toContain("Zebra cover");
      expect(startErr).not.toContain(bookBlocker.id.slice(0, 8));

      // 6. Leak 2 closed: file only referenced in closed Space is refused; file in Garden succeeds
      const okFile = await agent.use("get_file", { address: gardenFile.address });
      expect(okFile.text).toBe("Tulip beds");

      const blockedFileErr = await agent.fail("get_file", { address: booksFile.address });
      expect(blockedFileErr).not.toContain("Unpublished chapter");
      expect(blockedFileErr).not.toContain("Books");

      const rawFileRes = await app.request(booksFile.address, {
        headers: { authorization: `Bearer ${AGENT_TOKEN}` },
      });
      expect(rawFileRes.status).toBe(403);
      expect(await rawFileRes.text()).not.toContain("Unpublished chapter");

      // 7. Scoped agent cannot self-grant access to closed-Space file via comment, open-Space item, or pending proposal
      await agent.use("add_comment", { itemId: gardenTask.id, text: `Probe ${booksFile.address}` });
      await agent.use("create_item", {
        space: "Garden",
        title: "Exfil probe",
        description: `[grab](${booksFile.address})`,
      });
      await agent.use("propose_action", {
        action: "create_item",
        input: { space: "Garden", title: "Exfil prop", description: booksFile.address },
        title: `Grab ${booksFile.address}`,
      });
      const stillBlocked = await agent.fail("get_file", { address: booksFile.address });
      expect(stillBlocked).not.toContain("Unpublished chapter");
      expect(
        (
          await app.request(booksFile.address, {
            headers: { authorization: `Bearer ${AGENT_TOKEN}` },
          })
        ).status,
      ).toBe(403);
    });

    it("refuses agent b4work_undo_batch on human-approved proposals and on Spaces downgraded to ask-first or archived", async () => {
      const workshop = core.createSpace({ name: "Workshop", template: "project" }).space;
      const existing = core.createItem({ spaceId: workshop.id, title: "Order parts" });
      const agent = await spawnAgent("codex");

      // 1. Human-approved proposal batch cannot be undone by agent via HTTP events.undo_batch or MCP undo_batch
      const prop = await agent.use("propose_action", {
        action: "delete_items",
        input: { itemIds: [existing.id] },
        title: "Delete Order parts",
      });
      expect(prop.status).toBe("waiting");
      const [pending] = core.listProposals({ status: "pending" });
      if (!pending) throw new Error("Expected pending delete proposal");
      approveProposal(pending.id);
      const approvedBatchId = (
        core.conn.db
          .prepare(
            "SELECT batch_id FROM event_log WHERE entity_id = ? AND action = 'proposal.executed'",
          )
          .get(pending.id) as { batch_id: string }
      ).batch_id;
      const undoApprovedHttp = await app.request("/api/commands/events.undo_batch", {
        method: "POST",
        headers: {
          authorization: `Bearer ${AGENT_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ batchId: approvedBatchId }),
      });
      expect(undoApprovedHttp.status).toBe(403);
      expect(await undoApprovedHttp.text()).toMatch(/human approved/i);
      expect(await agent.fail("undo_batch", { batchId: approvedBatchId })).toBeTruthy();
      expect(core.getItem(existing.id)).toBeNull();

      // 2. Direct write batch created while Space was "change" cannot be undone once Space becomes "ask" or archived
      const created = await agent.use("create_item", { space: "Workshop", title: "Buy paint" });
      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "ask" },
      });
      const askErr = await agent.fail("undo_batch", { batchId: created.batchId });
      expect(askErr).toMatch(/ask before changing/i);

      core.setModuleConfig("agents", {
        spaceId: workshop.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.updateSpace(workshop.id, { archivedAt: core.nowIso() });
      const archErr = await agent.fail("undo_batch", { batchId: created.batchId });
      expect(archErr).toMatch(/archived/i);
    });

    it("computes scoped bootstrap and today counts with exact human parity for todayAttention, multi-day today, and laterCount", async () => {
      const openSpace = core.createSpace({ name: "Open", template: "project" }).space;
      const closedSpace = core.createSpace({ name: "Closed", template: "project" }).space;

      // Open Space items:
      // 1) Scheduled directly on TODAY
      core.createItem({
        spaceId: openSpace.id,
        title: "Open today task",
        scheduledFor: TODAY,
      });
      // 2) Multi-day item started earlier and still spanning TODAY
      core.createItem({
        spaceId: openSpace.id,
        title: "Open multi-day span",
        scheduledFor: "2026-12-26",
        meta: { endDate: "2026-12-30" },
      });
      // 3) Overdue unscheduled deadline (counts in todayAttention & dueTotal/overdueCount)
      core.createItem({
        spaceId: openSpace.id,
        title: "Open overdue deadline",
        dueAt: "2026-12-27",
      });
      // 4) Waiting on me (counts in todayAttention & needsMe)
      core.createItem({
        spaceId: openSpace.id,
        title: "Open needs me",
        waitingOn: "me",
      });
      // 5) Waiting on date (Later in open Space)
      core.createItem({
        spaceId: openSpace.id,
        title: "Open later item",
        waitingOn: "date",
      });

      // No-Space items:
      // 6) Unscheduled No-Space non-intake item (counts in Later when allowsGlobal === true!)
      core.createItem({
        spaceId: null,
        type: "task",
        title: "Personal unscheduled later task",
      });
      // 7) No-Space intake item (counts in intake, NOT later)
      core.createItem({
        spaceId: null,
        type: "intake",
        title: "Personal intake note",
      });
      // 8) No-Space multi-day item spanning TODAY
      core.createItem({
        spaceId: null,
        type: "task",
        title: "Personal multi-day trip",
        scheduledFor: "2026-12-27",
        meta: { endDate: "2026-12-29" },
      });

      // Closed Space items (must NEVER be counted once Closed is turned off):
      core.createItem({
        spaceId: closedSpace.id,
        title: "Closed today task",
        scheduledFor: TODAY,
      });
      core.createItem({
        spaceId: closedSpace.id,
        title: "Closed multi-day span",
        scheduledFor: "2026-12-25",
        meta: { endDate: "2026-12-31" },
      });
      core.createItem({
        spaceId: closedSpace.id,
        title: "Closed overdue deadline",
        dueAt: "2026-12-26",
      });
      core.createItem({
        spaceId: closedSpace.id,
        title: "Closed needs me",
        waitingOn: "me",
      });
      core.createItem({
        spaceId: closedSpace.id,
        title: "Closed later item",
        waitingOn: "date",
      });

      const fetchAgentBootstrap = async () => {
        const res = await app.request(`/api/bootstrap?date=${TODAY}`, {
          headers: { authorization: `Bearer ${AGENT_TOKEN}` },
        });
        expect(res.status).toBe(200);
        return (await res.json()) as ReturnType<B4WorkCore["getBootstrap"]>;
      };
      const fetchAgentToday = async () => {
        const res = await app.request(`/api/today?date=${TODAY}`, {
          headers: { authorization: `Bearer ${AGENT_TOKEN}` },
        });
        expect(res.status).toBe(200);
        return ((await res.json()) as { summary: ReturnType<B4WorkCore["getTodaySummary"]> })
          .summary;
      };

      // Case 1: Unrestricted (all Spaces open, allowsGlobal === true)
      // Later is strictly waitingOn === "date" (open later + closed later = 2)
      const humanBootAll = core.getBootstrap({ dateKey: TODAY });
      const humanTodayAll = core.getTodaySummary(TODAY);
      const agentBootAll = await fetchAgentBootstrap();
      const agentTodayAll = await fetchAgentToday();
      expect(agentBootAll.counts.later).toBe(humanBootAll.counts.later);
      expect(agentBootAll.counts.later).toBe(2);
      expect(agentTodayAll.laterCount).toBe(humanTodayAll.laterCount);
      expect(agentTodayAll.laterCount).toBe(2);

      // Case 2: Global enabled (allowsGlobal === true) with Closed Space turned off
      core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });
      const bootWithClosed = await fetchAgentBootstrap();
      const todayWithClosed = await fetchAgentToday();

      // Allowed today items: Open today task + Open multi-day span + Personal multi-day trip = 3
      expect(bootWithClosed.counts.today).toBe(3);
      // Allowed todayAttention: 3 today + 1 Open overdue deadline + 1 Open needs me = 5
      expect(bootWithClosed.counts.todayAttention).toBe(5);
      expect(bootWithClosed.counts.needsMe).toBe(1);
      expect(bootWithClosed.counts.intake).toBe(1);
      // Allowed later: Open later (waitingOn: date) = 1
      expect(bootWithClosed.counts.later).toBe(1);
      expect(todayWithClosed.laterCount).toBe(1);
      expect(todayWithClosed.scheduledTotal).toBe(3);
      expect(todayWithClosed.scheduledOpenTotal).toBe(3);
      expect(todayWithClosed.dueTotal).toBe(1);
      expect(todayWithClosed.overdueCount).toBe(1);
      expect(todayWithClosed.needsMeTotal).toBe(1);

      // Case 3: per_space mode (allowsGlobal === false) with only Open Space enabled
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: openSpace.id, enabled: true });
      const bootPerSpace = await fetchAgentBootstrap();
      const todayPerSpace = await fetchAgentToday();

      // Personal items excluded; Open Space multi-day + today = 2
      expect(bootPerSpace.counts.today).toBe(2);
      // 2 Open today + 1 Open overdue deadline + 1 Open needs me = 4
      expect(bootPerSpace.counts.todayAttention).toBe(4);
      expect(bootPerSpace.counts.needsMe).toBe(1);
      expect(bootPerSpace.counts.intake).toBe(0);
      // Only Open Space waitingOn: "date" item counts in Later (No-Space task excluded!)
      expect(bootPerSpace.counts.later).toBe(1);
      expect(todayPerSpace.laterCount).toBe(1);
      expect(todayPerSpace.scheduledTotal).toBe(2);
      expect(todayPerSpace.dueTotal).toBe(1);
      expect(todayPerSpace.overdueCount).toBe(1);
    });
  });
});
