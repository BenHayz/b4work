import type { AddressInfo } from "node:net";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { connectToDaemon, openDataFile } from "../mcp/api.ts";
import { type Agent, connectAgent } from "./agent.ts";

const titles = (list: Array<{ title: string }>) => list.map(({ title }) => title);

describe("MCP archived items, completed-date queries, and Trash search hints (#141)", () => {
  let core: B4WorkCore;
  let agent: Agent;
  let homeId: string;
  let workId: string;

  beforeEach(async () => {
    core = new B4WorkCore(":memory:", { clock: () => new Date("2026-12-22T12:00:00.000Z") });
    homeId = core.createSpace({ name: "Home", template: "life_area" }).space.id;
    workId = core.createSpace({ name: "Work", template: "project" }).space.id;
    agent = await connectAgent(await openDataFile(core));
  });

  afterEach(async () => {
    await agent.close();
    core.close();
  });

  it("returns archived finished items for completedFrom/completedTo, reports alsoArchived when archived: false, and restores via search + update_item", async () => {
    // Seed 8 completed items in October and 2 in November
    const octIds: string[] = [];
    for (let day = 2; day <= 23; day += 3) {
      const dd = String(day).padStart(2, "0");
      const title =
        day === 5 ? "Call the plumber about the boiler" : `October task ${octIds.length + 1}`;
      const item = core.createItem({ spaceId: homeId, title });
      core.updateItem(item.id, { completedAt: `2026-10-${dd}T12:00:00.000Z` });
      octIds.push(item.id);
    }
    expect(octIds).toHaveLength(8);

    const nov1 = core.createItem({ spaceId: homeId, title: "November task 1" });
    core.updateItem(nov1.id, { completedAt: "2026-11-04T12:00:00.000Z" });
    const nov2 = core.createItem({ spaceId: workId, title: "November task 2" });
    core.updateItem(nov2.id, { completedAt: "2026-11-12T12:00:00.000Z" });

    // Archive all 8 October items through MCP (just like an agent tidying up)
    const archivedBatch = await agent.use("update_item", { itemIds: octIds, archived: true });
    expect(archivedBatch.updated).toBe(8);

    // 1. "How many things did I finish in October?" -> returns 8, each clearly marked archived: true
    const october = await agent.use("list_items", {
      completedFrom: "2026-10-01",
      completedTo: "2026-10-31",
    });
    expect(october.total).toBe(8);
    expect(october.items).toHaveLength(8);
    expect(october).not.toHaveProperty("alsoArchived");
    for (const item of october.items) {
      expect(item.archived).toBe(true);
      expect(typeof item.archivedAt).toBe("string");
    }

    // completedTo alone also includes archived items completed on or before Oct 31
    const throughOct = await agent.use("list_items", { completedTo: "2026-10-31" });
    expect(throughOct.total).toBe(8);

    // 2. Explicit archived: false alongside completedFrom/completedTo honors false and reports alsoArchived
    const octActiveOnly = await agent.use("list_items", {
      completedFrom: "2026-10-01",
      completedTo: "2026-10-31",
      archived: false,
    });
    expect(octActiveOnly).toEqual({ total: 0, alsoArchived: 8 });

    // 3. "When did I last call the plumber?" -> b4work_search finds the archived item with archived: true
    const plumberSearch = await agent.use("search", { query: "plumber" });
    expect(plumberSearch.found).toBe(1);
    expect(plumberSearch.results).toEqual([
      {
        kind: "item",
        id: octIds[1]?.slice(0, 8),
        title: "Call the plumber about the boiler",
        space: "Home",
        done: true,
        archived: true,
      },
    ]);

    // 4. Bring the plumber item back via b4work_update_item({ archived: false })
    const restored = await agent.use("update_item", {
      itemIds: [plumberSearch.results[0].id],
      archived: false,
    });
    expect(restored.title).toBe("Call the plumber about the boiler");
    expect(restored).not.toHaveProperty("archived");
    expect(restored).not.toHaveProperty("archivedAt");

    // Subsequent search shows it without archived: true
    const afterRestoreSearch = await agent.use("search", { query: "plumber" });
    expect(afterRestoreSearch.results[0]).not.toHaveProperty("archived");

    // Mixed active (1) + archived (7) in October:
    const mixedOct = await agent.use("list_items", {
      completedFrom: "2026-10-01",
      completedTo: "2026-10-31",
    });
    expect(mixedOct.total).toBe(8);
    expect(mixedOct.items.filter((i: { archived?: boolean }) => i.archived === true)).toHaveLength(
      7,
    );
    expect(
      mixedOct.items.filter((i: { archived?: boolean }) => i.archived === undefined),
    ).toHaveLength(1);

    const mixedActiveOnly = await agent.use("list_items", {
      completedFrom: "2026-10-01",
      completedTo: "2026-10-31",
      archived: false,
    });
    expect(mixedActiveOnly.total).toBe(1);
    expect(mixedActiveOnly.alsoArchived).toBe(7);
    expect(titles(mixedActiveOnly.items)).toEqual(["Call the plumber about the boiler"]);

    // When no archived items match in November, alsoArchived is omitted
    const novActiveOnly = await agent.use("list_items", {
      completedFrom: "2026-11-01",
      completedTo: "2026-11-30",
      archived: false,
    });
    expect(novActiveOnly.total).toBe(2);
    expect(novActiveOnly).not.toHaveProperty("alsoArchived");
  });

  it("supports archived omitted, false, true, and 'also' combined with other filters while keeping view: 'Archived'", async () => {
    const bugLabel = core.createLabel({ spaceId: workId, name: "bug", color: "#ef4444" });
    const homeLabel = core.createLabel({ spaceId: homeId, name: "house", color: "#22c55e" });

    const activeOpen = core.createItem({
      spaceId: workId,
      title: "Active open bug",
      priority: "high",
      labelIds: [bugLabel.id],
    });
    const activeDone = core.createItem({
      spaceId: workId,
      title: "Active done bug",
      priority: "high",
      labelIds: [bugLabel.id],
    });
    core.updateItem(activeDone.id, { completedAt: "2026-10-10T12:00:00.000Z" });

    const archivedDone = core.createItem({
      spaceId: workId,
      title: "Archived done bug",
      priority: "high",
      labelIds: [bugLabel.id],
    });
    core.updateItem(archivedDone.id, { completedAt: "2026-10-15T12:00:00.000Z" });
    core.updateItem(archivedDone.id, { archivedAt: "2026-11-01T12:00:00.000Z" });

    const archivedOpen = core.createItem({
      spaceId: workId,
      title: "Archived open bug",
      priority: "low",
      labelIds: [bugLabel.id],
    });
    core.updateItem(archivedOpen.id, { archivedAt: "2026-11-02T12:00:00.000Z" });

    const archivedHome = core.createItem({
      spaceId: homeId,
      title: "Archived home chore",
      labelIds: [homeLabel.id],
    });
    core.updateItem(archivedHome.id, { completedAt: "2026-10-20T12:00:00.000Z" });
    core.updateItem(archivedHome.id, { archivedAt: "2026-11-03T12:00:00.000Z" });

    // Omitted / false: only active open items
    expect(titles((await agent.use("list_items", { space: "Work", label: "bug" })).items)).toEqual([
      activeOpen.title,
    ]);
    expect(
      titles(
        (await agent.use("list_items", { space: "Work", label: "bug", archived: false })).items,
      ),
    ).toEqual([activeOpen.title]);

    // archived: true combined with space + label returns both open and done archived items in Work
    const workArchived = await agent.use("list_items", {
      space: "Work",
      label: "bug",
      archived: true,
    });
    expect(workArchived.total).toBe(2);
    expect(titles(workArchived.items).sort()).toEqual(["Archived done bug", "Archived open bug"]);
    expect(workArchived.items.every((i: { archived?: boolean }) => i.archived === true)).toBe(true);

    // archived: true + priority + completedFrom combines freely
    const workArchivedHighOct = await agent.use("list_items", {
      space: "Work",
      label: "bug",
      priority: ["high"],
      completedFrom: "2026-10-01",
      archived: true,
    });
    expect(titles(workArchivedHighOct.items)).toEqual(["Archived done bug"]);

    // archived: true + includeCompleted: false returns only open archived items
    const workArchivedOpenOnly = await agent.use("list_items", {
      space: "Work",
      label: "bug",
      archived: true,
      includeCompleted: false,
    });
    expect(titles(workArchivedOpenOnly.items)).toEqual(["Archived open bug"]);

    // archived: "also" combined with space + label returns active and archived items together
    const workAlso = await agent.use("list_items", {
      space: "Work",
      label: "bug",
      archived: "also",
    });
    expect(workAlso.total).toBe(4);
    expect(titles(workAlso.items).sort()).toEqual([
      "Active done bug",
      "Active open bug",
      "Archived done bug",
      "Archived open bug",
    ]);

    // archived: "also" + includeCompleted: false returns only open items (both active and archived)
    const workAlsoOpen = await agent.use("list_items", {
      space: "Work",
      label: "bug",
      archived: "also",
      includeCompleted: false,
    });
    expect(titles(workAlsoOpen.items).sort()).toEqual(["Active open bug", "Archived open bug"]);

    // Backward compatibility: view: "Archived" still works across Spaces and marks archived: true
    const archivedView = await agent.use("list_items", { view: "Archived" });
    expect(archivedView.total).toBe(3);
    expect(titles(archivedView.items).sort()).toEqual([
      "Archived done bug",
      "Archived home chore",
      "Archived open bug",
    ]);
    expect(archivedView.items.every((i: { archived?: boolean }) => i.archived === true)).toBe(true);

    // Combining view with archived still refuses cleanly
    expect(await agent.fail("list_items", { view: "Archived", archived: true })).toBe(
      "Error: A view has its own filters. Leave out archived.",
    );
  });

  it("sorts archived hits after active items, pages, and habits in b4work_search and respects Space scope", async () => {
    // Archived item has an exact title match ("Boiler"), while active item only matches in description
    const archivedExact = core.createItem({ spaceId: homeId, title: "Boiler" });
    core.updateItem(archivedExact.id, {
      completedAt: "2026-10-05T12:00:00.000Z",
      archivedAt: "2026-11-01T12:00:00.000Z",
    });
    const archivedComment = core.createItem({
      spaceId: homeId,
      title: "Winter checkup",
    });
    core.createItemComment({
      itemId: archivedComment.id,
      kind: "note",
      body: "Inspected the boiler pressure gauge",
    });
    core.updateItem(archivedComment.id, { archivedAt: "2026-11-02T12:00:00.000Z" });

    const activeBody = core.createItem({
      spaceId: workId,
      title: "Inspect basement pipes",
      description: "Check the boiler leak",
    });
    core.createPage({
      spaceId: homeId,
      title: "Maintenance",
      contentMd: "Annual boiler service checklist",
    });
    core.setModuleConfig("habits", { spaceId: homeId, enabled: true });
    core.createHabit({
      spaceId: homeId,
      title: "Boiler meter log",
      targetPerWeek: 1,
    });

    const searchRes = await agent.use("search", { query: "boiler" });
    expect(searchRes.found).toBe(5);
    // All non-archived results (habit, item, page) come strictly BEFORE archived ones
    const firstArchivedIdx = searchRes.results.findIndex(
      (r: { archived?: boolean }) => r.archived === true,
    );
    expect(firstArchivedIdx).toBe(3);
    const activePart = searchRes.results.slice(0, 3);
    const archivedPart = searchRes.results.slice(3);
    expect(activePart.every((r: { archived?: boolean }) => r.archived === undefined)).toBe(true);
    expect(archivedPart.every((r: { archived?: boolean }) => r.archived === true)).toBe(true);
    expect(titles(activePart).sort()).toEqual([
      "Boiler meter log",
      "Inspect basement pipes",
      "Maintenance",
    ]);
    expect(titles(archivedPart).sort()).toEqual(["Boiler", "Winter checkup"]);
    expect(
      archivedPart.find((r: { title: string }) => r.title === "Winter checkup")?.text,
    ).toContain("boiler pressure gauge");

    // onlyOpen: true excludes archived items
    const openOnly = await agent.use("search", { query: "boiler", onlyOpen: true });
    expect(titles(openOnly.results)).toEqual([activeBody.title]);

    // Searching by short ID finds an archived item directly
    const byId = await agent.use("search", { query: archivedExact.id.slice(0, 8) });
    expect(byId.found).toBe(1);
    expect(byId.results[0]).toMatchObject({ title: "Boiler", archived: true });

    // Closing Home to agents hides all Home archived items from search and list_items
    core.setModuleConfig("agents", { spaceId: homeId, enabled: false });
    const afterCloseSearch = await agent.use("search", { query: "boiler" });
    expect(titles(afterCloseSearch.results)).toEqual(["Inspect basement pipes"]);
    const afterCloseList = await agent.use("list_items", {
      completedFrom: "2026-10-01",
      completedTo: "2026-10-31",
    });
    expect(afterCloseList).toEqual({ total: 0 });
  });

  it("reports inTrash on empty b4work_search strictly within allowed Spaces and without leaking details", async () => {
    const privateSpace = core.createSpace({ name: "Private", template: "life_area" }).space;
    const deletedSpace = core.createSpace({ name: "Old project", template: "project" }).space;
    core.setModuleConfig("habits", { spaceId: homeId, enabled: true });
    core.setModuleConfig("habits", { spaceId: privateSpace.id, enabled: true });

    // Trashed item matching title + description + comment (must deduplicate to 1!)
    const trashedHome = core.createItem({
      spaceId: homeId,
      title: "Fix cobalt lamp",
      description: "Need cobalt glass shade",
    });
    core.createItemComment({
      itemId: trashedHome.id,
      kind: "note",
      body: "Ordered cobalt bulb",
    });
    core.deleteItem(trashedHome.id);

    // Trashed page in allowed Space
    const trashedPage = core.createPage({
      spaceId: workId,
      title: "Cobalt palette",
      contentMd: "Deep blue notes",
    });
    core.deletePage(trashedPage.id);

    // Trashed habit in allowed Space
    const trashedHabit = core.createHabit({
      spaceId: homeId,
      title: "Sketch cobalt study",
      targetPerWeek: 3,
    });
    core.deleteHabit(trashedHabit.id);

    // Trashed item in a CLOSED Space -> must NEVER be counted!
    const trashedClosed = core.createItem({
      spaceId: privateSpace.id,
      title: "Secret cobalt diary",
    });
    core.deleteItem(trashedClosed.id);

    // Trashed personal item -> must NEVER be counted in per_space mode!
    const trashedPersonal = core.createItem({
      title: "Personal cobalt gift",
    });
    core.deleteItem(trashedPersonal.id);

    // Item in a deleted Space -> must NEVER be counted!
    const inDeletedSpace = core.createItem({
      spaceId: deletedSpace.id,
      title: "Cobalt blueprint",
    });
    core.deleteItem(inDeletedSpace.id);
    core.deleteSpace(deletedSpace.id);

    // Restrict agent to Home and Work (per_space mode -> Private & personal are closed)
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: homeId, enabled: true });
    core.setModuleConfig("agents", { spaceId: workId, enabled: true });
    core.setModuleConfig("agents", { spaceId: privateSpace.id, enabled: false });

    // All kinds: 1 item (deduplicated) + 1 page + 1 habit = 3 in allowed Spaces
    const allEmpty = await agent.use("search", { query: "cobalt" });
    expect(allEmpty).toEqual({ found: 0, inTrash: 3 });
    const serialized = JSON.stringify(allEmpty);
    expect(serialized).not.toMatch(/lamp|palette|study|Secret|Personal|blueprint|Home|Work/i);

    // kind: "item" -> 1 item only
    expect(await agent.use("search", { query: "cobalt", kind: "item" })).toEqual({
      found: 0,
      inTrash: 1,
    });
    // kind: "page" -> 1 page only
    expect(await agent.use("search", { query: "cobalt", kind: "page" })).toEqual({
      found: 0,
      inTrash: 1,
    });
    // space filter narrows Trash count too
    expect(await agent.use("search", { query: "cobalt", space: "Work", kind: "item" })).toEqual({
      found: 0,
    });
    expect(await agent.use("search", { query: "cobalt", space: "Home", kind: "item" })).toEqual({
      found: 0,
      inTrash: 1,
    });
    // ID prefix match on trashed item reports inTrash: 1 without revealing anything
    expect(await agent.use("search", { query: trashedHome.id.slice(0, 8) })).toEqual({
      found: 0,
      inTrash: 1,
    });

    // Searching exclusively for words in closed Space or personal Trash yields { found: 0 } (zero leak!)
    expect(await agent.use("search", { query: "diary" })).toEqual({ found: 0 });
    expect(await agent.use("search", { query: "gift" })).toEqual({ found: 0 });
    expect(await agent.use("search", { query: "blueprint" })).toEqual({ found: 0 });

    // Once a real active match exists (even a habit), inTrash is omitted
    const activeCobalt = core.createItem({ spaceId: workId, title: "Ship cobalt theme" });
    const nonEmpty = await agent.use("search", { query: "cobalt" });
    expect(nonEmpty.found).toBe(1);
    expect(nonEmpty).not.toHaveProperty("inTrash");
    core.deleteItem(activeCobalt.id);

    // Permanent purge removes the trashed item from inTrash count too
    core.purgeFromTrash({ entityType: "item", id: trashedHome.id });
    core.purgeFromTrash({ entityType: "item", id: activeCobalt.id });
    expect(await agent.use("search", { query: "cobalt", kind: "item" })).toEqual({ found: 0 });
  });

  it("exposes clear archived descriptions, compatible JSON schema, and works identically over HTTP daemon", async () => {
    const { tools } = await agent.client.listTools();
    const listTool = tools.find((t) => t.name === "b4work_list_items");
    const updateTool = tools.find((t) => t.name === "b4work_update_item");
    expect(listTool).toBeDefined();
    expect(updateTool).toBeDefined();

    // Schema stays compatible with all MCP clients (no $ref, const, or allOf)
    expect(JSON.stringify(listTool?.inputSchema)).not.toMatch(/"(\$ref|const|allOf)"/);
    const listProps = listTool?.inputSchema.properties as Record<string, { description?: string }>;
    const updateProps = updateTool?.inputSchema.properties as Record<
      string,
      { description?: string }
    >;
    expect(listProps.archived?.description).toContain("completedFrom");
    expect(listProps.archived?.description).toContain('"also"');
    expect(updateProps.archived?.description).toContain("search");
    expect(updateProps.archived?.description).toContain("completed-date");

    // Verify end-to-end over real HTTP daemon as well
    const oct = core.createItem({ spaceId: homeId, title: "Service the boiler" });
    core.updateItem(oct.id, { completedAt: "2026-10-14T12:00:00.000Z" });
    core.updateItem(oct.id, { archivedAt: "2026-11-01T12:00:00.000Z" });
    const trashed = core.createItem({ spaceId: homeId, title: "Discarded quartz quote" });
    core.deleteItem(trashed.id);

    const { fetch } = createApp(core, {
      authToken: "human-token-archived-141-0123",
      agentToken: "agent-token-archived-141-0123",
    });
    const server = serve({ fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const httpAgent = await connectAgent(connectToDaemon(url, "agent-token-archived-141-0123"));
    try {
      const listed = await httpAgent.use("list_items", {
        completedFrom: "2026-10-01",
        completedTo: "2026-10-31",
      });
      expect(listed.total).toBe(1);
      expect(listed.items[0]).toMatchObject({ title: "Service the boiler", archived: true });

      const searched = await httpAgent.use("search", { query: "boiler" });
      expect(searched).toEqual({
        found: 1,
        results: [
          {
            kind: "item",
            id: oct.id.slice(0, 8),
            title: "Service the boiler",
            space: "Home",
            done: true,
            archived: true,
          },
        ],
      });

      const emptyTrash = await httpAgent.use("search", { query: "quartz" });
      expect(emptyTrash).toEqual({ found: 0, inTrash: 1 });
    } finally {
      await httpAgent.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
