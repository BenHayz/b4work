import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runAddCommand } from "../cli-commands.ts";
import { runEditCommand, runListCommand, runListsCommand } from "../cli-lists.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";
import { openCliWorkspace } from "./cliWorkspace.ts";

const HUMAN_TOKEN = "space-lists-human-token-12345";
const AGENT_TOKEN = "space-lists-agent-token-67890";

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);

function firstList<T extends { id: string }>(lists?: readonly T[]): T {
  const first = lists?.[0];
  if (!first) throw new Error("Expected default list on Space");
  return first;
}

describe("Space Lists across HTTP API, Agent permissions, MCP, and CLI", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;
  let now: Date;

  beforeEach(() => {
    now = at("2026-12-26");
    core = new B4WorkCore(":memory:", { clock: () => now });
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => core.close());

  function req(token: string, method: string, path: string, body?: unknown) {
    return app.request(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  it("supports HTTP list CRUD, reorder, and item filtering by listId", async () => {
    const { space: workshop, lists: workshopLists } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const general = firstList(workshopLists);

    // POST /api/spaces/:spaceId/lists
    const createRes = await req(HUMAN_TOKEN, "POST", `/api/spaces/${workshop.id}/lists`, {
      name: "Website launch",
      description: "Launch v2",
      color: "#10b981",
    });
    expect(createRes.status).toBe(201);
    const { list } = (await createRes.json()) as {
      list: { id: string; slug: string; name: string; color: string };
    };
    expect(list.slug).toBe("website-launch");
    expect(list.color).toBe("#10b981");

    // GET /api/spaces/:spaceId/lists returns both General and Website launch
    const listRes = await req(HUMAN_TOKEN, "GET", `/api/spaces/${workshop.id}/lists`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      lists: Array<{ list: { id: string }; openItems: number }>;
    };
    expect(listed.lists.map((l) => l.list.id)).toEqual([general.id, list.id]);

    // PATCH /api/lists/:id
    const patchRes = await req(HUMAN_TOKEN, "PATCH", `/api/lists/${list.id}`, {
      description: "Updated scope",
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { list: { description: string } }).list.description).toBe(
      "Updated scope",
    );

    // Create items in Website launch and default General list and filter GET /api/items?listId=...
    const itemInList = await req(HUMAN_TOKEN, "POST", "/api/items", {
      spaceId: workshop.id,
      listId: list.id,
      title: "Update homepage",
    });
    expect(itemInList.status).toBe(201);
    const itemInGeneral = await req(HUMAN_TOKEN, "POST", "/api/items", {
      spaceId: workshop.id,
      title: "General maintenance",
    });
    expect(itemInGeneral.status).toBe(201);

    const filteredRes = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/items?spaceId=${workshop.id}&listId=${list.id}`,
    );
    const filtered = (await filteredRes.json()) as { items: Array<{ title: string }> };
    expect(filtered.items.map((i) => i.title)).toEqual(["Update homepage"]);

    const generalRes = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/items?spaceId=${workshop.id}&listId=${general.id}`,
    );
    const inGeneral = (await generalRes.json()) as { items: Array<{ title: string }> };
    expect(inGeneral.items.map((i) => i.title)).toEqual(["General maintenance"]);

    // DELETE /api/lists/:id soft-deletes the list and its items
    const delRes = await req(HUMAN_TOKEN, "DELETE", `/api/lists/${list.id}`);
    expect(delRes.status).toBe(200);
    expect(
      ((await delRes.json()) as { deleted: boolean; affectedItems: number }).affectedItems,
    ).toBe(1);
  });

  it("enforces per-Space agent permission tiers (Change / Ask / Nothing) and MCP list tools", async () => {
    const { space: openSpace } = core.createSpace({ name: "Workshop", template: "life_area" });
    const { space: askSpace } = core.createSpace({ name: "Finance", template: "life_area" });
    const { space: closedSpace } = core.createSpace({ name: "Private", template: "life_area" });

    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", {
      spaceId: openSpace.id,
      enabled: true,
      settings: { access: "change" },
    });
    core.setModuleConfig("agents", {
      spaceId: askSpace.id,
      enabled: true,
      settings: { access: "ask" },
    });
    core.setModuleConfig("agents", {
      spaceId: closedSpace.id,
      enabled: false,
    });

    const secretList = core.createList({ spaceId: closedSpace.id, name: "Secret plan" });
    const askList = core.createList({ spaceId: askSpace.id, name: "Tax prep" });

    // Direct HTTP: agent cannot read closed Space's lists, cannot call human-only POST/DELETE
    expect((await req(AGENT_TOKEN, "GET", `/api/spaces/${closedSpace.id}/lists`)).status).toBe(403);
    expect(
      (
        await req(AGENT_TOKEN, "POST", `/api/spaces/${openSpace.id}/lists`, {
          name: "Bypass",
        })
      ).status,
    ).toBe(403);
    expect((await req(AGENT_TOKEN, "DELETE", `/api/lists/${askList.id}`)).status).toBe(403);

    const agent = await connectAgent(await openDataFile(core));
    try {
      // 1. Change tier: create & update list directly
      const created = (await agent.use("create_list", {
        space: "Workshop",
        name: "Website launch",
        description: "Launch tasks",
      })) as { id: string; name: string; description: string };
      expect(created.name).toBe("Website launch");

      const updated = (await agent.use("update_list", {
        list: "Website launch",
        space: "Workshop",
        description: "Updated launch tasks",
      })) as { description: string };
      expect(updated.description).toBe("Updated launch tasks");

      // 2. Ask tier: create_list & update_list transparently become pending proposals
      const queuedCreate = (await agent.use("create_list", {
        space: "Finance",
        name: "Budget audit",
      })) as { status: string; id: string };
      expect(queuedCreate.status).toBe("waiting");
      expect(core.listLists(askSpace.id).map((l) => l.name)).toEqual(["General", "Tax prep"]);

      const queuedUpdate = (await agent.use("update_list", {
        space: "Finance",
        list: "Tax prep",
        description: "Should wait",
      })) as { status: string };
      expect(queuedUpdate.status).toBe("waiting");
      expect(core.getList(askList.id)?.description).toBe("");

      // 3. Closed Space isolation: list_lists never leaks Secret plan
      const allListed = (await agent.use("list_lists")) as {
        lists: Array<{ name: string; space?: string }>;
      };
      expect(allListed.lists.map((l) => l.name)).toContain("Website launch");
      expect(allListed.lists.map((l) => l.name)).toContain("Tax prep");
      expect(allListed.lists.map((l) => l.name)).not.toContain("Secret plan");
      expect(await agent.fail("create_list", { space: "Private", name: "Leak test" })).toContain(
        'There is no Space called "Private" that agents can use.',
      );
      expect(await agent.fail("list_items", { list: secretList.id })).toContain("no list");

      // 4. Item tools with list (infer space, default to General, switch lists)
      const itemInList = (await agent.use("create_item", {
        title: "Polish copy",
        list: "Website launch",
      })) as { id: string; space: string; list: string };
      expect(itemInList.space).toBe("Workshop");
      expect(itemInList.list).toBe("Website launch");

      const itemInGeneral = (await agent.use("create_item", {
        title: "Clean bench",
        space: "Workshop",
      })) as { id: string; list: string };
      expect(itemInGeneral.list).toBe("General");

      const onlyListItems = (await agent.use("list_items", {
        space: "Workshop",
        list: "Website launch",
      })) as { items: Array<{ title: string }> };
      expect(onlyListItems.items.map((i) => i.title)).toEqual(["Polish copy"]);

      const generalItems = (await agent.use("list_items", {
        space: "Workshop",
        list: "General",
      })) as { items: Array<{ title: string }> };
      expect(generalItems.items.map((i) => i.title)).toEqual(["Clean bench"]);

      const movedToGeneral = (await agent.use("update_item", {
        itemIds: [itemInList.id],
        list: "General",
      })) as { list?: string };
      expect(movedToGeneral.list).toBe("General");

      await agent.use("update_item", {
        itemIds: [itemInList.id],
        list: "Website launch",
      });

      // 5. Briefing and space context include active lists
      const briefing = (await agent.use("get_briefing")) as {
        spaces: Array<{ name: string; lists?: Array<{ name: string }> }>;
      };
      const workshopBrief = briefing.spaces.find((s) => s.name === "Workshop");
      expect(workshopBrief?.lists?.map((l) => l.name)).toContain("Website launch");

      const ctx = (await agent.use("get_space_context", { space: "Workshop" })) as {
        lists?: Array<{ name: string }>;
      };
      expect(ctx.lists?.map((l) => l.name)).toContain("Website launch");

      // 6. Propose create_list, update_list, delete_list
      const delProposal = (await agent.use("propose_action", {
        action: "delete_list",
        input: { space: "Workshop", list: "Website launch" },
        title: "Delete Website launch list",
      })) as { status: string; id: string };
      expect(delProposal.status).toBe("waiting");

      const createProposal = (await agent.use("propose_action", {
        action: "create_list",
        input: { space: "Workshop", name: "Q3 roadmap" },
        title: "Add Q3 roadmap",
      })) as { status: string };
      expect(createProposal.status).toBe("waiting");

      const updateProposal = (await agent.use("propose_action", {
        action: "update_list",
        input: { space: "Workshop", list: "Website launch", name: "Launch v2" },
        title: "Rename Website launch",
      })) as { status: string };
      expect(updateProposal.status).toBe("waiting");

      expect(core.listLists(openSpace.id).some((l) => l.name === "Website launch")).toBe(true);
      expect(itemInGeneral.id).toBeTruthy();
    } finally {
      await agent.close();
    }
  });

  it("supports CLI commands: lists, lists add/edit/archive/delete, add/edit/list --list", async () => {
    const ws = await openCliWorkspace({ isRunning: true });
    try {
      ws.core.createSpace({ name: "Workshop", template: "life_area" });

      // b4work lists add
      const added = await ws.run(runListsCommand, {
        action: "add",
        target: "Website launch",
        space: "Workshop",
      });
      expect(added.code).toBe(0);
      expect(added.out).toContain("Added list");
      expect(added.out).toContain("Website launch");

      // b4work lists --space Workshop
      const listedSpace = await ws.run(runListsCommand, { space: "Workshop" });
      expect(listedSpace.code).toBe(0);
      expect(listedSpace.out).toContain("Website launch");

      // b4work lists (all Spaces)
      const allLists = await ws.run(runListsCommand, {});
      expect(allLists.code).toBe(0);
      expect(allLists.out).toContain("Website launch (Workshop)");

      // b4work add --list
      const addItem = await ws.run(runAddCommand, {
        rawText: "Write launch notes",
        listFlag: "Website launch",
        json: true,
      });
      expect(addItem.code).toBe(0);
      const addedItemJson = JSON.parse(addItem.out) as {
        item: { id: string; listId: string | null };
      };
      expect(addedItemJson.item.listId).toBeTruthy();

      // Add a second item without --list (defaults to General list)
      await ws.run(runAddCommand, { rawText: "Sweep shop floor", spaceFlag: "Workshop" });

      // b4work list --list "Website launch" and --list General
      const listInLaunch = await ws.run(runListCommand, {
        space: "Workshop",
        list: "Website launch",
      });
      expect(listInLaunch.code).toBe(0);
      expect(listInLaunch.out).toContain("Write launch notes");
      expect(listInLaunch.out).not.toContain("Sweep shop floor");

      const listGeneral = await ws.run(runListCommand, { space: "Workshop", list: "General" });
      expect(listGeneral.code).toBe(0);
      expect(listGeneral.out).toContain("Sweep shop floor");
      expect(listGeneral.out).not.toContain("Write launch notes");

      // b4work edit <id> --list General and back to Website launch
      const moveToGeneral = await ws.run(runEditCommand, {
        idOrPrefix: addedItemJson.item.id.slice(0, 8),
        list: "General",
        json: true,
      });
      expect(moveToGeneral.code).toBe(0);

      const setList = await ws.run(runEditCommand, {
        idOrPrefix: addedItemJson.item.id.slice(0, 8),
        list: "Website launch",
        json: true,
      });
      expect(setList.code).toBe(0);
      expect((JSON.parse(setList.out) as { item: { listId: string | null } }).item.listId).toBe(
        addedItemJson.item.listId,
      );

      // b4work lists edit, archive, delete
      const editList = await ws.run(runListsCommand, {
        action: "edit",
        target: "Website launch",
        space: "Workshop",
        description: "Updated",
      });
      expect(editList.code).toBe(0);
      expect(editList.out).toContain("Updated list");

      const archList = await ws.run(runListsCommand, {
        action: "archive",
        target: "Website launch",
        space: "Workshop",
      });
      expect(archList.code).toBe(0);
      expect(archList.out).toContain("Archived list");

      const delList = await ws.run(runListsCommand, {
        action: "delete",
        target: "Website launch",
        space: "Workshop",
      });
      expect(delList.code).toBe(0);
      expect(delList.out).toContain("Deleted list");
      expect(delList.out).toContain("1 item moved to trash");
    } finally {
      await ws.close();
    }
  });

  it("covers API/MCP/CLI audit invariants: reorder shape, MCP archive proposal in change-tier Space, CLI --done/--status/--promote-subtasks, and 100-char cap", async () => {
    const { space: workshop, lists: workshopLists } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const workshopGeneral = firstList(workshopLists);
    const l1 = core.createList({
      spaceId: workshop.id,
      name: "Beta List",
    });
    const l2 = core.createList({
      spaceId: workshop.id,
      name: "Alpha List",
    });

    // POST /api/spaces/:spaceId/lists/reorder returns { lists: SpaceList[] }
    const reorderRes = await req(HUMAN_TOKEN, "POST", `/api/spaces/${workshop.id}/lists/reorder`, {
      ids: [l2.id, l1.id, workshopGeneral.id],
    });
    expect(reorderRes.status).toBe(200);
    const reorderBody = (await reorderRes.json()) as { lists: Array<{ id: string }> };
    expect(Array.isArray(reorderBody.lists)).toBe(true);
    expect(reorderBody.lists.map((l) => l.id)).toEqual([l2.id, l1.id, workshopGeneral.id]);

    // b4work_update_list({ archived: true }) queues an approval in a "change"-tier Space (not 403)
    core.setModuleConfig("agents", { globalMode: "enabled" });
    const agent = await connectAgent(await openDataFile(core));
    try {
      const archResult = (await agent.use("update_list", {
        list: "Alpha List",
        archived: true,
      })) as { id: string; status: string; message: string };
      expect(archResult.status).toBe("waiting");
      expect(archResult.message).toContain("approval");
      expect(core.getList(l2.id)?.archivedAt).toBeNull();

      // 101-char list name is rejected cleanly by MCP schema
      await expect(
        agent.use("create_list", {
          space: "Workshop",
          name: "x".repeat(101),
        }),
      ).rejects.toThrow();
    } finally {
      await agent.close();
    }

    // CLI `b4work list --done` with >50 open items, custom done `--status`, and `--promote-subtasks`
    const ws = await openCliWorkspace({ isRunning: true });
    try {
      const { space: cliSpace, statuses: cliStatuses } = ws.core.createSpace({
        name: "Workshop",
        template: "life_area",
      });
      const cliTodo = cliStatuses.find((s) => s.group === "todo");
      const cliShipped = ws.core.createStatus({
        spaceId: cliSpace.id,
        name: "Shipped",
        group: "done",
      });
      for (let i = 0; i < 55; i += 1) {
        ws.core.createItem({
          spaceId: cliSpace.id,
          statusId: cliTodo?.id ?? null,
          title: `Open task ${i}`,
        });
      }
      ws.core.createItem({
        spaceId: cliSpace.id,
        statusId: cliShipped.id,
        title: "Finished flagship",
      });

      const listDone = await ws.run(runListCommand, { space: "Workshop", done: true, json: true });
      expect(listDone.code).toBe(0);
      const doneJson = JSON.parse(listDone.out) as {
        total: number;
        items: Array<{ title: string }>;
      };
      expect(doneJson.total).toBe(1);
      expect(doneJson.items.map((i) => i.title)).toEqual(["Finished flagship"]);

      const listCustomDone = await ws.run(runListCommand, {
        space: "Workshop",
        status: "Shipped",
        json: true,
      });
      expect(listCustomDone.code).toBe(0);
      const customJson = JSON.parse(listCustomDone.out) as {
        total: number;
        items: Array<{ title: string }>;
      };
      expect(customJson.total).toBe(1);
      expect(customJson.items.map((i) => i.title)).toEqual(["Finished flagship"]);

      ws.core.createList({
        spaceId: cliSpace.id,
        name: "Alpha Initiative",
      });

      // Bulk subtask promotion via CLI (`--promote-subtasks` and `--clear-parent`)
      const checklistParent = ws.core.createItem({
        spaceId: cliSpace.id,
        title: "Checklist wrapper",
      });
      const sub1 = ws.core.createItem({
        spaceId: cliSpace.id,
        parentId: checklistParent.id,
        title: "Step 1",
      });
      const sub2 = ws.core.createItem({
        spaceId: cliSpace.id,
        parentId: checklistParent.id,
        title: "Step 2",
      });
      const sub3 = ws.core.createItem({
        spaceId: cliSpace.id,
        parentId: checklistParent.id,
        title: "Step 3",
      });
      const clearSingle = await ws.run(runEditCommand, {
        idOrPrefix: sub1.id.slice(0, 8),
        clearParent: true,
        json: true,
      });
      expect(clearSingle.code).toBe(0);
      expect(ws.core.getItem(sub1.id)?.parentId).toBeNull();

      const promoteRest = await ws.run(runEditCommand, {
        idOrPrefix: checklistParent.id.slice(0, 8),
        list: "Alpha Initiative",
        promoteSubtasks: true,
        json: true,
      });
      expect(promoteRest.code).toBe(0);
      const promoteJson = JSON.parse(promoteRest.out) as { promotedSubtasks: number };
      expect(promoteJson.promotedSubtasks).toBe(2);
      expect(ws.core.getItem(sub2.id)?.parentId).toBeNull();
      expect(ws.core.getItem(sub3.id)?.parentId).toBeNull();
      expect(ws.core.getItem(sub2.id)?.listId).toBe(ws.core.getItem(checklistParent.id)?.listId);
      expect(ws.core.getItem(sub3.id)?.listId).toBe(ws.core.getItem(checklistParent.id)?.listId);
    } finally {
      await ws.close();
    }

    // MCP bulk `parentId: null` promotion works via both `b4work_update_item` and `b4work_propose_action`
    const mcpParent = core.createItem({
      spaceId: workshop.id,
      listId: l1.id,
      title: "MCP parent",
    });
    const mcpSub1 = core.createItem({
      spaceId: workshop.id,
      parentId: mcpParent.id,
      title: "MCP sub 1",
    });
    const mcpSub2 = core.createItem({
      spaceId: workshop.id,
      parentId: mcpParent.id,
      title: "MCP sub 2",
    });
    const mcpSub3 = core.createItem({
      spaceId: workshop.id,
      parentId: mcpParent.id,
      title: "MCP sub 3",
    });
    const mcpSub4 = core.createItem({
      spaceId: workshop.id,
      parentId: mcpParent.id,
      title: "MCP sub 4",
    });
    const mcpAgent = await connectAgent(await openDataFile(core));
    try {
      await mcpAgent.use("update_item", {
        itemIds: [mcpSub1.id, mcpSub2.id],
        parentId: null,
      });
      expect(core.getItem(mcpSub1.id)?.parentId).toBeNull();
      expect(core.getItem(mcpSub2.id)?.parentId).toBeNull();
      expect(core.getItem(mcpSub1.id)?.listId).toBe(l1.id);

      const bulkProp = (await mcpAgent.use("propose_action", {
        action: "update_item",
        title: "Promote 2 subtasks",
        input: { itemIds: [mcpSub3.id, mcpSub4.id], parentId: null },
      })) as { status: string };
      expect(bulkProp.status).toBe("waiting");
    } finally {
      await mcpAgent.close();
    }
  });
});
