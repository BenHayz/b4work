import type { Actor, SpaceWithMeta } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

const TODAY = "2026-12-22";
const USER: { actor: Actor } = { actor: { type: "user", id: "local" } };

describe("Safe targeted edits (#140), wiki-link rename refactor (#139), and reliable page lookup (#35)", () => {
  let core: B4WorkCore;
  let agent: Agent;
  let house: SpaceWithMeta;
  let boat: SpaceWithMeta;

  beforeEach(async () => {
    core = new B4WorkCore(":memory:");
    core.setModuleConfig("pages", { globalMode: "enabled" });
    core.setModuleConfig("agents", { globalMode: "enabled" });
    house = core.createSpace({ name: "House", template: "project" });
    boat = core.createSpace({ name: "Boat", template: "project" });
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    await agent.close();
    core.close();
  });

  describe("#140 targeted page/note edits, item conflict safety, search pagination, and partial page reads", () => {
    it("applies literal find/replaceWith on pages, handles 0/multiple matches, and preserves $&", async () => {
      const page = core.createPage({
        spaceId: house.space.id,
        title: "Offers",
        contentMd: [
          "# Offers",
          "- 2201 Pine Ave — waiting for reply",
          "- 88 Oak Rd — draft",
          "- Note: waiting for reply on inspection too",
        ].join("\n"),
      });

      // Missing match fails cleanly without changing the page
      expect(
        await agent.fail("write_page", {
          pageId: page.id,
          find: "9999 Maple Ln",
          replaceWith: "updated",
        }),
      ).toMatch(/Could not find that text/);
      expect(core.getPage(page.id)?.version).toBe(1);

      // Ambiguous match (>1) without everywhere: true refuses and changes nothing
      expect(
        await agent.fail("write_page", {
          pageId: page.id,
          find: "waiting for reply",
          replaceWith: "confirmed",
        }),
      ).toMatch(/Found that text 2 times.*everywhere: true/);
      expect(core.getPage(page.id)?.version).toBe(1);

      // Unique match succeeds with literal $& / $1 preserved and reports changed + line
      const single = await agent.use("write_page", {
        pageId: page.id,
        find: "- 2201 Pine Ave — waiting for reply",
        replaceWith: "- 2201 Pine Ave — countered at $305k ($& / $1)",
      });
      expect(single).toMatchObject({
        changed: "1 place",
        line: "- 2201 Pine Ave — countered at $305k ($& / $1)",
        version: 2,
      });
      expect(core.getPage(page.id)?.contentMd).toContain(
        "- 2201 Pine Ave — countered at $305k ($& / $1)",
      );

      // everywhere: true replaces all occurrences and reports lines
      core.updatePage(page.id, {
        contentMd: "alpha TODO one\nbeta TODO two\ngamma done",
      });
      const multi = await agent.use("write_page", {
        pageId: page.id,
        find: "TODO",
        replaceWith: "DONE",
        everywhere: true,
      });
      expect(multi).toMatchObject({
        changed: "2 places",
        lines: ["alpha DONE one", "beta DONE two"],
      });
      expect(core.getPage(page.id)?.contentMd).toBe("alpha DONE one\nbeta DONE two\ngamma done");
    });

    it("supports find/replaceWith on daily logs without overwriting user notes", async () => {
      core.upsertDailyLog(
        { dateKey: TODAY, contentMd: "Morning coffee\n- Call inspector (pending)" },
        USER,
      );
      const res = await agent.use("write_page", {
        dailyLog: TODAY,
        find: "(pending)",
        replaceWith: "(scheduled for 2pm)",
      });
      expect(res).toMatchObject({
        changed: "1 place",
        line: "- Call inspector (scheduled for 2pm)",
      });
      const log = await agent.use("get_page", { dailyLog: TODAY });
      expect(log.text).toBe("Morning coffee\n- Call inspector (scheduled for 2pm)");
    });

    it("enforces expectedVersion on whole item description replacement and supports targeted item edits", async () => {
      const emptyItem = core.createItem({
        spaceId: house.space.id,
        title: "Empty notes item",
      });
      // Writing initial description when currently empty is allowed without expectedVersion
      await agent.use("update_item", {
        itemIds: [emptyItem.id],
        description: "First line\nStatus: open",
      });
      expect(core.getItem(emptyItem.id)?.description).toBe("First line\nStatus: open");

      // Replacing a non-empty description without expectedVersion is refused
      expect(
        await agent.fail("update_item", {
          itemIds: [emptyItem.id],
          description: "Wiped everything",
        }),
      ).toMatch(
        /To replace the description, read the item and give its version as expectedVersion/,
      );
      expect(core.getItem(emptyItem.id)?.description).toBe("First line\nStatus: open");

      // Concurrent human edit causes stale expectedVersion to fail cleanly
      const readBefore = await agent.use("get_item", { itemId: emptyItem.id });
      core.updateItem(
        emptyItem.id,
        { description: "First line\nStatus: open\nUser added a note" },
        USER,
      );
      expect(
        await agent.fail("update_item", {
          itemIds: [emptyItem.id],
          description: "Overwritten by agent",
          expectedVersion: readBefore.version,
        }),
      ).toMatch(/has changed since you read it/);
      expect(core.getItem(emptyItem.id)?.description).toContain("User added a note");

      // Targeted find/replaceWith works cleanly without clobbering the user's added note
      const targeted = await agent.use("update_item", {
        itemIds: [emptyItem.id],
        find: "Status: open",
        replaceWith: "Status: reviewed",
      });
      expect(targeted).toMatchObject({
        changed: "1 place",
        line: "Status: reviewed",
      });
      expect(core.getItem(emptyItem.id)?.description).toBe(
        "First line\nStatus: reviewed\nUser added a note",
      );
    });

    it("lets two targeted proposals on the same page both be approved cleanly with compact diffs", async () => {
      const page = core.createPage({
        spaceId: house.space.id,
        title: "Checklist",
        contentMd: "- Roof: pending\n- Plumbing: pending\n- Paint: done",
      });

      // Standing orders must NEVER auto-approve targeted find/replace edits
      core.createStandingOrder({
        name: "Allow page updates",
        commandId: "pages.update",
        spaceId: house.space.id,
        maxPerHour: 20,
        enabled: true,
      });

      // Invalid find fails immediately at proposal time
      expect(
        await agent.fail("propose_action", {
          action: "write_page",
          title: "Bad edit",
          input: { pageId: page.id, find: "Missing text", replaceWith: "x" },
        }),
      ).toMatch(/Could not find that text/);

      const p1 = await agent.use("propose_action", {
        action: "write_page",
        title: "Mark roof checked",
        input: { pageId: page.id, find: "- Roof: pending", replaceWith: "- Roof: inspected" },
      });
      const p2 = await agent.use("propose_action", {
        action: "write_page",
        title: "Mark plumbing checked",
        input: {
          pageId: page.id,
          find: "- Plumbing: pending",
          replaceWith: "- Plumbing: inspected",
        },
      });
      expect(p1.status).toBe("waiting");
      expect(p2.status).toBe("waiting");

      // Check compact proposal diff preview before approving
      const pending = core.listProposals({ status: "pending", pageId: page.id });
      const diffs = core.computeProposalDiffs(pending);
      const firstProposal = pending.find((p) => p.title === "Mark roof checked");
      expect(firstProposal).toBeDefined();
      const diff = firstProposal ? diffs[firstProposal.id] : undefined;
      expect(diff?.stale).toBeFalsy();
      expect(diff?.textDiffs?.[0]?.field).toBe("contentMd");
      expect(diff?.textDiffs?.[0]?.before).toContain("- Roof: pending");
      expect(diff?.textDiffs?.[0]?.after).toContain("- Roof: inspected");

      // Approve BOTH proposals sequentially — neither conflicts with the other!
      const cmdExecutor = (
        proposal: { commandId: string; payload: Record<string, unknown> },
        opts: Parameters<B4WorkCore["updatePage"]>[2],
      ) => {
        const { id, ...rest } = proposal.payload;
        return core.updatePage(String(id), rest, opts);
      };
      for (const prop of pending) {
        const approved = core.approveProposal(prop.id, cmdExecutor, USER);
        expect(approved.proposal.status).toBe("executed");
      }
      expect(core.getPage(page.id)?.contentMd).toBe(
        "- Roof: inspected\n- Plumbing: inspected\n- Paint: done",
      );
    });

    it("paginates b4work_search with true found total and nextOffset across 60+ matches", async () => {
      for (let i = 1; i <= 65; i += 1) {
        core.createPage({
          spaceId: house.space.id,
          title: `Orchard log ${String(i).padStart(2, "0")}`,
          contentMd: `Notes about trellis batch ${i}`,
        });
      }

      const page1 = await agent.use("search", { query: "trellis", kind: "page", limit: 20 });
      expect(page1.found).toBe(65);
      expect(page1.results).toHaveLength(20);
      expect(page1.nextOffset).toBe(20);

      const page2 = await agent.use("search", {
        query: "trellis",
        kind: "page",
        limit: 20,
        offset: page1.nextOffset,
      });
      expect(page2.found).toBe(65);
      expect(page2.results).toHaveLength(20);
      expect(page2.nextOffset).toBe(40);

      const seen = new Set([
        ...(page1.results as Array<{ id: string }>).map((r) => r.id),
        ...(page2.results as Array<{ id: string }>).map((r) => r.id),
      ]);
      expect(seen.size).toBe(40);

      const tail = await agent.use("search", {
        query: "trellis",
        kind: "page",
        limit: 30,
        offset: 40,
      });
      expect(tail.found).toBe(65);
      expect(tail.results).toHaveLength(25);
      expect(tail.nextOffset).toBeUndefined();
    });

    it("supports partial page reads via outline, heading, and fromLine/lines", async () => {
      const lines = [
        "# House Handbook",
        "Intro line.",
        "",
        "## Costs",
        "- Paint: $400",
        "- Lumber: $900",
        "",
        "### Taxes",
        "- County: $1200",
        "",
        "## Schedule",
        "- Week 1: prep",
        "- Week 2: paint",
      ];
      const page = core.createPage({
        spaceId: house.space.id,
        title: "House Handbook",
        contentMd: lines.join("\n"),
      });

      const outline = await agent.use("get_page", { pageId: page.id, outline: true });
      expect(outline.text).toBeUndefined();
      expect(outline.totalLines).toBe(lines.length);
      expect(outline.headings).toEqual([
        { level: 1, text: "House Handbook", line: 1 },
        { level: 2, text: "Costs", line: 4 },
        { level: 3, text: "Taxes", line: 8 },
        { level: 2, text: "Schedule", line: 11 },
      ]);

      const costs = await agent.use("get_page", { pageId: page.id, heading: "Costs" });
      expect(costs.fromLine).toBe(4);
      expect(costs.toLine).toBe(9);
      expect(costs.totalLines).toBe(lines.length);
      expect(costs.text).toContain("- Paint: $400");
      expect(costs.text).toContain("### Taxes");
      expect(costs.text).not.toContain("## Schedule");

      expect(await agent.fail("get_page", { pageId: page.id, heading: "Missing" })).toMatch(
        /No heading "Missing".*Headings: House Handbook, Costs, Taxes, Schedule/,
      );

      const slice1 = await agent.use("get_page", { pageId: page.id, fromLine: 1, lines: 5 });
      expect(slice1.fromLine).toBe(1);
      expect(slice1.toLine).toBe(5);
      expect(slice1.totalLines).toBe(lines.length);
      expect(slice1.nextFromLine).toBe(6);
      expect(slice1.text).toBe(lines.slice(0, 5).join("\n"));

      const sliceLast = await agent.use("get_page", { pageId: page.id, fromLine: 11, lines: 10 });
      expect(sliceLast.fromLine).toBe(11);
      expect(sliceLast.toLine).toBe(13);
      expect(sliceLast.nextFromLine).toBeUndefined();
    });
  });

  describe("#139 wiki-link updates on page rename (agents + humans + closed-Space boundaries)", () => {
    it("updates accessible links on agent rename, respects closed Spaces, and undoes atomically", async () => {
      // Turn Agents OFF in Boat (closed Space) while House stays open
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: house.space.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: boat.space.id, enabled: false });

      const target = core.createPage({
        spaceId: house.space.id,
        title: "Roof Plan",
        contentMd: "Main roof spec. Self link: [[Roof Plan]].",
      });
      const citingPage = core.createPage({
        spaceId: house.space.id,
        title: "House Index",
        contentMd: "See [[Roof Plan#Costs|Roof costs]] and `[[Roof Plan]]`.",
      });
      const activeItem = core.createItem({
        spaceId: house.space.id,
        title: "Order shingles",
        description: "Follow [[Roof Plan]].",
      });
      const archivedItem = core.createItem({
        spaceId: house.space.id,
        title: "Old quote",
        description: "Archived ref to [[Roof Plan]].",
      });
      core.updateItem(archivedItem.id, { archivedAt: "2026-12-01T12:00:00.000Z" });
      const comment = core.createItemComment({
        itemId: activeItem.id,
        body: "Checked [[Roof Plan|the plan]].",
        kind: "note",
      });
      const { template } = core.createSpaceItemTemplate({
        spaceId: house.space.id,
        name: "Contractor visit",
        title: "Inspect [[Roof Plan]]",
        description: "Bring [[Roof Plan]]",
        subtasks: ["Review [[Roof Plan]]"],
      });
      core.updateSpace(house.space.id, {
        settings: { ...house.space.settings, agentInstructions: "Always read [[Roof Plan]]." },
      });

      // Closed Space (Boat) has a page AND instructions mentioning [[Roof Plan]] — MUST stay untouched & unrevealed!
      const secretPage = core.createPage({
        spaceId: boat.space.id,
        title: "Private Boat Secret",
        contentMd: "Cross ref [[Roof Plan]] in closed Space.",
      });
      core.updateSpace(boat.space.id, {
        settings: { ...boat.space.settings, agentInstructions: "Private [[Roof Plan]]." },
      });

      // Trashed page in House — agents must NOT touch Trash (prevents leaking Trash titles via undo_batch)
      const trashedPage = core.createPage({
        spaceId: house.space.id,
        title: "Deleted Draft",
        contentMd: "Old [[Roof Plan]].",
      });
      core.deletePage(trashedPage.id);

      const renamed = await agent.use("write_page", {
        pageId: target.id,
        title: "Metal Roof Plan",
      });

      expect(renamed.title).toBe("Metal Roof Plan");
      expect(renamed.linksUpdated).toEqual({
        pages: 1, // citingPage (target's own self-link is updated alongside the rename itself)
        items: 2, // activeItem + archivedItem
        comments: 1,
      });
      // Closed Spaces are never scanned or counted (no link-count oracle), and protected Space
      // settings (`itemTemplates` and `agentInstructions`) are never mutated by direct agent renames.
      expect(renamed.linksLeftUntouched).toBeUndefined();
      expect(renamed.note).toBeUndefined();
      // Never leak closed Space name, page title, or ID
      expect(JSON.stringify(renamed)).not.toContain("Boat");
      expect(JSON.stringify(renamed)).not.toContain("Private Boat Secret");

      // Accessible places updated cleanly, code preserved
      expect(core.getPage(target.id)?.contentMd).toContain("[[Metal Roof Plan]]");
      expect(core.getPage(citingPage.id)?.contentMd).toBe(
        "See [[Metal Roof Plan#Costs|Roof costs]] and `[[Roof Plan]]`.",
      );
      expect(core.getItem(activeItem.id)?.description).toBe("Follow [[Metal Roof Plan]].");
      expect(core.getItem(archivedItem.id)?.description).toBe(
        "Archived ref to [[Metal Roof Plan]].",
      );
      expect(core.listItemComments(activeItem.id).find((c) => c.id === comment.id)?.body).toBe(
        "Checked [[Metal Roof Plan|the plan]].",
      );
      const templateAfterAgent = core
        .listSpaceItemTemplates(house.space.id)
        .find((t) => t.id === template.id);
      expect(templateAfterAgent?.title).toBe("Inspect [[Roof Plan]]");
      expect(templateAfterAgent?.description).toBe("Bring [[Roof Plan]]");
      expect(templateAfterAgent?.subtasks).toEqual(["Review [[Roof Plan]]"]);
      expect(core.getSpace(house.space.id)?.settings.agentInstructions).toBe(
        "Always read [[Roof Plan]].",
      );

      // Closed Space and Trash stayed completely untouched!
      expect(core.getPage(secretPage.id)?.contentMd).toBe(
        "Cross ref [[Roof Plan]] in closed Space.",
      );
      expect(core.getSpace(boat.space.id)?.settings.agentInstructions).toBe(
        "Private [[Roof Plan]].",
      );
      const trashedAfterAgent = core.listTrash();
      expect(trashedAfterAgent.some((t) => t.id === trashedPage.id)).toBe(true);
      core.restoreFromTrash({ entityType: "page", id: trashedPage.id });
      expect(core.getPage(trashedPage.id)?.contentMd).toBe("Old [[Roof Plan]].");

      // Agent undo_batch atomically reverts rename AND all accessible link updates!
      const undone = await agent.use("undo_batch", { batchId: renamed.batchId });
      expect(undone.undone).toHaveLength(5);
      expect(core.getPage(target.id)?.title).toBe("Roof Plan");
      expect(core.getPage(citingPage.id)?.contentMd).toContain("[[Roof Plan#Costs|Roof costs]]");
      expect(core.getItem(archivedItem.id)?.description).toBe("Archived ref to [[Roof Plan]].");
      expect(
        core.listSpaceItemTemplates(house.space.id).find((t) => t.id === template.id)?.title,
      ).toBe("Inspect [[Roof Plan]]");
      expect(core.getSpace(house.space.id)?.settings.agentInstructions).toBe(
        "Always read [[Roof Plan]].",
      );
    });

    it("omits closed-Space skip counts from HTTP and MCP responses and skips ask-first and archived Spaces on agent rename", async () => {
      const askSpace = core.createSpace({ name: "WorkshopAsk", template: "project" }).space;
      const archivedSpace = core.createSpace({ name: "OldHouse", template: "project" }).space;
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", {
        spaceId: house.space.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.setModuleConfig("agents", {
        spaceId: askSpace.id,
        enabled: true,
        settings: { access: "ask" },
      });
      core.setModuleConfig("agents", {
        spaceId: archivedSpace.id,
        enabled: true,
        settings: { access: "change" },
      });
      core.setModuleConfig("agents", { spaceId: boat.space.id, enabled: false });

      const target = core.createPage({
        spaceId: house.space.id,
        title: "Pump Manual",
        contentMd: "Pump details",
      });
      const houseRef = core.createPage({
        spaceId: house.space.id,
        title: "House Ops",
        contentMd: "See [[Pump Manual]]",
      });
      const askRef = core.createPage({
        spaceId: askSpace.id,
        title: "Workshop Ops",
        contentMd: "See [[Pump Manual]]",
      });
      const archivedRef = core.createPage({
        spaceId: archivedSpace.id,
        title: "Archive Ops",
        contentMd: "See [[Pump Manual]]",
      });
      core.updateSpace(archivedSpace.id, { archivedAt: "2026-12-24T12:00:00.000Z" });
      const closedRef = core.createPage({
        spaceId: boat.space.id,
        title: "Closed Ops",
        contentMd: "See [[Pump Manual]]",
      });

      // Verify HTTP POST /api/commands/pages.update omits skippedClosedSpaceLinks for agents
      const app = createApp(core, { authToken: "human-token", agentToken: "agent-token" });
      const httpRes = await app.request("/api/commands/pages.update", {
        method: "POST",
        headers: {
          authorization: "Bearer agent-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          id: target.id,
          title: "Well Pump Manual",
          refactorWikiLinks: true,
        }),
      });
      expect(httpRes.status).toBe(200);
      const httpJson = (await httpRes.json()) as {
        effects?: Record<string, unknown>;
      };
      expect(httpJson.effects?.refactoredPages).toBe(1);
      expect(httpJson.effects?.skippedClosedSpaceLinks).toBeUndefined();

      expect(core.getPage(houseRef.id)?.contentMd).toBe("See [[Well Pump Manual]]");
      expect(core.getPage(askRef.id)?.contentMd).toBe("See [[Pump Manual]]");
      expect(core.getPage(archivedRef.id)?.contentMd).toBe("See [[Pump Manual]]");
      expect(core.getPage(closedRef.id)?.contentMd).toBe("See [[Pump Manual]]");
    });

    it("updates archived items, trashed entities, Space templates, instructions, and user page templates on human rename with atomic undo/redo", () => {
      const target = core.createPage({
        spaceId: house.space.id,
        title: "Garden Spec",
        contentMd: "Spec body",
      });
      const archivedItem = core.createItem({
        spaceId: house.space.id,
        title: "Archived garden task",
        description: "See [[Garden Spec]]",
      });
      core.updateItem(archivedItem.id, { archivedAt: "2026-12-01T12:00:00.000Z" });
      const trashedItem = core.createItem({
        spaceId: house.space.id,
        title: "Trashed garden task",
        description: "Trashed ref [[Garden Spec]]",
      });
      core.deleteItem(trashedItem.id);
      const trashedPage = core.createPage({
        spaceId: house.space.id,
        title: "Trashed garden note",
        contentMd: "Trashed page ref [[Garden Spec]]",
      });
      core.deletePage(trashedPage.id);
      const { template: itemTemplate } = core.createSpaceItemTemplate({
        spaceId: house.space.id,
        name: "Planting",
        title: "Prep [[Garden Spec]]",
        description: "Checklist from [[Garden Spec]]",
        subtasks: ["Check [[Garden Spec]]"],
      });
      const pageTemplate = core.createUserPageTemplate({
        name: "Season Log",
        contentMd: "Linked to [[Garden Spec]].",
      });
      core.updateSpace(house.space.id, {
        settings: { ...house.space.settings, agentInstructions: "Follow [[Garden Spec]]." },
      });

      const outcome = core.updatePageWithRefactor(
        target.id,
        { title: "Orchard Spec", refactorWikiLinks: true },
        USER,
      );
      expect(outcome.page.title).toBe("Orchard Spec");
      expect(outcome.refactoredPages).toBe(1); // trashedPage
      expect(outcome.refactoredItems).toBe(2); // archivedItem + trashedItem
      expect(outcome.refactoredTemplates).toBe(2); // itemTemplate + pageTemplate
      expect(outcome.refactoredInstructions).toBe(1); // house agentInstructions
      expect(outcome.batchId).toBeTruthy();

      expect(core.getItem(archivedItem.id)?.description).toBe("See [[Orchard Spec]]");
      expect(
        core.listSpaceItemTemplates(house.space.id).find((t) => t.id === itemTemplate.id)?.title,
      ).toBe("Prep [[Orchard Spec]]");
      expect(core.getSpace(house.space.id)?.settings.agentInstructions).toBe(
        "Follow [[Orchard Spec]].",
      );
      expect(core.listUserPageTemplates().find((t) => t.id === pageTemplate.id)?.contentMd).toBe(
        "Linked to [[Orchard Spec]].",
      );

      // Undo reverses ALL changes (including Trashed items/pages!) without failing
      core.undoBatch(outcome.batchId as string, USER);
      expect(core.getPage(target.id)?.title).toBe("Garden Spec");
      expect(core.getItem(archivedItem.id)?.description).toBe("See [[Garden Spec]]");
      expect(core.getSpace(house.space.id)?.settings.agentInstructions).toBe(
        "Follow [[Garden Spec]].",
      );
      expect(core.listUserPageTemplates().find((t) => t.id === pageTemplate.id)?.contentMd).toBe(
        "Linked to [[Garden Spec]].",
      );

      // Redo re-applies cleanly and restoring from Trash shows the updated link
      core.redoBatch(outcome.batchId as string, USER);
      core.restoreFromTrash({ entityType: "item", id: trashedItem.id });
      core.restoreFromTrash({ entityType: "page", id: trashedPage.id });
      expect(core.getItem(trashedItem.id)?.description).toBe("Trashed ref [[Orchard Spec]]");
      expect(core.getPage(trashedPage.id)?.contentMd).toBe("Trashed page ref [[Orchard Spec]]");
    });

    it("reports linksLeftUntouched cleanly when an agent renames a page to a title with wiki-link delimiters without counting closed Spaces", async () => {
      core.setModuleConfig("agents", { spaceId: boat.space.id, enabled: false });
      const target = core.createPage({
        spaceId: house.space.id,
        title: "Budget",
        contentMd: "Numbers",
      });
      core.createPage({
        spaceId: house.space.id,
        title: "Summary",
        contentMd: "See [[Budget]]",
      });
      core.createPage({
        spaceId: boat.space.id,
        title: "Closed Summary",
        contentMd: "Private [[Budget]]",
      });

      const res = await agent.use("write_page", {
        pageId: target.id,
        title: "Budget [2027]",
      });
      expect(res.title).toBe("Budget [2027]");
      expect(res.linksLeftUntouched).toBe(1);
      expect(res.note).toMatch(/#, \|, \[, or \]/);
    });
  });

  describe("#35 exact & title-only page lookup with Space preference", () => {
    it("finds an exact-title page even when 65 newer pages mention its title in their body", async () => {
      const target = core.createPage({
        spaceId: house.space.id,
        title: "Harvest plan",
        contentMd: "Original long harvest plan.",
      });
      for (let i = 1; i <= 65; i += 1) {
        core.createPage({
          spaceId: house.space.id,
          title: `Daily note ${i}`,
          contentMd: `Checked [[Harvest plan]] on day ${i}.`,
        });
      }

      const app = createApp(core, { authToken: "human-token", agentToken: "agent-token" });
      const exactRes = await app.request(
        `/api/pages?titleExact=${encodeURIComponent("Harvest plan")}&preferSpaceId=${house.space.id}`,
        { headers: { authorization: "Bearer human-token" } },
      );
      expect(exactRes.status).toBe(200);
      const exactJson = (await exactRes.json()) as { pages: Array<{ id: string; title: string }> };
      expect(exactJson.pages.map((p) => p.id)).toEqual([target.id]);

      const containsRes = await app.request(
        `/api/pages?titleContains=${encodeURIComponent("harvest")}&limit=10`,
        { headers: { authorization: "Bearer human-token" } },
      );
      expect(containsRes.status).toBe(200);
      const containsJson = (await containsRes.json()) as {
        pages: Array<{ id: string; title: string }>;
      };
      expect(containsJson.pages.map((p) => p.id)).toEqual([target.id]);
    });

    it("resolves duplicate titles with the same Space-first deterministic order as backlinks", async () => {
      const houseNotes = core.createPage({
        spaceId: house.space.id,
        title: "Notes",
        contentMd: "House notes",
      });
      const boatNotes = core.createPage({
        spaceId: boat.space.id,
        title: "Notes",
        contentMd: "Boat notes",
      });
      core.createPage({
        spaceId: house.space.id,
        title: "House Hub",
        contentMd: "See [[Notes]]",
      });
      core.createPage({
        spaceId: boat.space.id,
        title: "Boat Hub",
        contentMd: "See [[Notes]]",
      });

      const houseOrdered = core.listPages({
        titleExact: "Notes",
        preferSpaceId: house.space.id,
      });
      const boatOrdered = core.listPages({
        titleExact: "Notes",
        preferSpaceId: boat.space.id,
      });
      expect(houseOrdered[0]?.id).toBe(houseNotes.id);
      expect(boatOrdered[0]?.id).toBe(boatNotes.id);

      // Backlinks resolve identically: House Hub -> houseNotes, Boat Hub -> boatNotes
      expect(core.getPageBacklinks(houseNotes.id).backlinks.map((b) => b.title)).toEqual([
        "House Hub",
      ]);
      expect(core.getPageBacklinks(boatNotes.id).backlinks.map((b) => b.title)).toEqual([
        "Boat Hub",
      ]);
    });

    it("resolves titleExact pages in archived Spaces, prefers active Spaces on ties, and keeps closed Spaces hidden from agents", async () => {
      const archivedSpace = core.createSpace({ name: "Old Barn", template: "project" });
      const archivedOnly = core.createPage({
        spaceId: archivedSpace.space.id,
        title: "Barn Spec",
        contentMd: "# Barn Spec\n\n## Timber\nOak beams",
      });
      const activeNotes = core.createPage({
        spaceId: house.space.id,
        title: "Shared Notes",
        contentMd: "Active house notes",
      });
      const archivedNotes = core.createPage({
        spaceId: archivedSpace.space.id,
        title: "Shared Notes",
        contentMd: "Old barn notes",
      });
      // Give archivedNotes a newer updatedAt so sorting must explicitly prefer active Spaces
      core.conn.db
        .prepare("UPDATE pages SET updated_at = ? WHERE id = ?")
        .run("2026-12-25T10:00:00.000Z", activeNotes.id);
      core.conn.db
        .prepare("UPDATE pages SET updated_at = ? WHERE id = ?")
        .run("2026-12-26T10:00:00.000Z", archivedNotes.id);

      const closedArchived = core.createSpace({ name: "Secret Vault", template: "project" });
      core.setModuleConfig("agents", { spaceId: closedArchived.space.id, enabled: false });
      core.createPage({
        spaceId: closedArchived.space.id,
        title: "Vault Blueprint",
        contentMd: "Top secret",
      });

      core.updateSpace(archivedSpace.space.id, { archivedAt: "2026-12-27T00:00:00.000Z" });
      core.updateSpace(closedArchived.space.id, { archivedAt: "2026-12-27T00:00:00.000Z" });

      // 1. titleExact finds the archived Space page, while general listing/titleContains still hide it
      expect(core.listPages({ titleExact: "Barn Spec" }).map((p) => p.id)).toEqual([
        archivedOnly.id,
      ]);
      expect(core.listPages({ titleContains: "Barn Spec" })).toEqual([]);

      // 2. Active Space wins ahead of archived Space even with older updatedAt, while same-Space still wins first
      expect(
        core
          .listPages({ titleExact: "Shared Notes", preferSpaceId: boat.space.id })
          .map((p) => p.id),
      ).toEqual([activeNotes.id, archivedNotes.id]);
      expect(
        core
          .listPages({ titleExact: "Shared Notes", preferSpaceId: archivedSpace.space.id })
          .map((p) => p.id),
      ).toEqual([archivedNotes.id, activeNotes.id]);

      // Backlinks resolve identically: link from Boat resolves to activeNotes ahead of archivedNotes
      const boatLinkPage = core.createPage({
        spaceId: boat.space.id,
        title: "Boat Links",
        contentMd: "See [[Shared Notes]] and [[Barn Spec]].",
      });
      const outgoing = core.getPageBacklinks(boatLinkPage.id).outgoing;
      expect(outgoing.find((o) => o.target === "Shared Notes")?.pageId).toBe(activeNotes.id);
      expect(outgoing.find((o) => o.target === "Barn Spec")?.pageId).toBe(archivedOnly.id);

      // 3. Closed Spaces (even archived ones) stay hidden from agents under GET /api/pages?titleExact=...
      const app = createApp(core, { authToken: "human-token", agentToken: "agent-token" });
      const humanRes = await app.request(
        `/api/pages?titleExact=${encodeURIComponent("Vault Blueprint")}`,
        { headers: { authorization: "Bearer human-token" } },
      );
      expect(humanRes.status).toBe(200);
      expect(((await humanRes.json()) as { pages: Array<{ title: string }> }).pages).toHaveLength(
        1,
      );

      const agentRes = await app.request(
        `/api/pages?titleExact=${encodeURIComponent("Vault Blueprint")}`,
        { headers: { authorization: "Bearer agent-token" } },
      );
      expect(agentRes.status).toBe(200);
      expect(((await agentRes.json()) as { pages: Array<{ title: string }> }).pages).toEqual([]);
    });

    it("single-change Undo on one agent page rename never reverts wiki-link updates from another rename in the same batch", async () => {
      const alpha = core.createPage({ spaceId: house.space.id, title: "Alpha", contentMd: "A" });
      const beta = core.createPage({ spaceId: house.space.id, title: "Beta", contentMd: "B" });
      const refA = core.createPage({
        spaceId: house.space.id,
        title: "Ref A",
        contentMd: "Links to [[Alpha]].",
      });
      const refB = core.createPage({
        spaceId: house.space.id,
        title: "Ref B",
        contentMd: "Links to [[Beta]].",
      });
      const index = core.createPage({
        spaceId: house.space.id,
        title: "Index",
        contentMd: "Both [[Alpha]] and [[Beta]].",
      });

      // Two agent renames within 2 minutes share one MCP batchId
      const renamedAlpha = await agent.use("write_page", { pageId: alpha.id, title: "Alpha 2" });
      const renamedBeta = await agent.use("write_page", { pageId: beta.id, title: "Beta 2" });
      expect(renamedBeta.batchId).toBe(renamedAlpha.batchId);
      expect(core.getPage(refA.id)?.contentMd).toBe("Links to [[Alpha 2]].");
      expect(core.getPage(refB.id)?.contentMd).toBe("Links to [[Beta 2]].");
      expect(core.getPage(index.id)?.contentMd).toBe("Both [[Alpha 2]] and [[Beta 2]].");

      // Single-change Undo on Alpha's rename reverts Alpha + Ref A, keeps Beta + Ref B + Index's Beta 2 link!
      const alphaEvent = core
        .listHistory({ limit: 20 })
        .find((e) => e.action === "page.updated" && e.entityId === alpha.id);
      expect(alphaEvent).toBeDefined();
      const undoneAlpha = core.undoChange(alphaEvent?.id ?? "", USER);
      expect(undoneAlpha.keptCount).toBe(1); // Index was modified later by Beta's rename
      expect(core.getPage(alpha.id)?.title).toBe("Alpha");
      expect(core.getPage(refA.id)?.contentMd).toBe("Links to [[Alpha]].");
      expect(core.getPage(beta.id)?.title).toBe("Beta 2");
      expect(core.getPage(refB.id)?.contentMd).toBe("Links to [[Beta 2]].");
      expect(core.getPage(index.id)?.contentMd).toContain("[[Beta 2]]");

      // Also verify an unlinked rename followed by a linked rename in the same batch doesn't pull the second's links
      const gamma = core.createPage({ spaceId: house.space.id, title: "Gamma", contentMd: "G" });
      const delta = core.createPage({ spaceId: house.space.id, title: "Delta", contentMd: "D" });
      const refDelta = core.createPage({
        spaceId: house.space.id,
        title: "Ref Delta",
        contentMd: "See [[Delta]].",
      });
      await agent.use("write_page", { pageId: gamma.id, title: "Gamma 2" });
      await agent.use("write_page", { pageId: delta.id, title: "Delta 2" });
      const gammaEvent = core
        .listHistory({ limit: 20 })
        .find((e) => e.action === "page.updated" && e.entityId === gamma.id);
      expect(core.undoChange(gammaEvent?.id ?? "", USER).keptCount).toBe(0);
      expect(core.getPage(gamma.id)?.title).toBe("Gamma");
      expect(core.getPage(delta.id)?.title).toBe("Delta 2");
      expect(core.getPage(refDelta.id)?.contentMd).toBe("See [[Delta 2]].");
    });
  });
});
