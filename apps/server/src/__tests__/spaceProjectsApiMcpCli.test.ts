import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runAddCommand } from "../cli-commands.ts";
import { runEditCommand, runListCommand, runProjectCommand } from "../cli-projects.ts";
import { runProjectsCommand } from "../cli-space.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";
import { openCliWorkspace } from "./cliWorkspace.ts";

const HUMAN_TOKEN = "space-projects-human-token-12345";
const AGENT_TOKEN = "space-projects-agent-token-67890";

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);

describe("Space Projects across HTTP API, Agent permissions, MCP, and CLI", () => {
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

  it("supports HTTP project CRUD, item filtering by projectId, and All-Projects overview", async () => {
    const { space: workshop } = core.createSpace({ name: "Workshop", template: "life_area" });
    const { space: moving } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-02-01",
    });

    // POST /api/spaces/:spaceId/projects
    const createRes = await req(HUMAN_TOKEN, "POST", `/api/spaces/${workshop.id}/projects`, {
      name: "Website launch",
      description: "Launch v2",
      targetDate: "2027-01-15",
      color: "#10b981",
    });
    expect(createRes.status).toBe(201);
    const { project } = (await createRes.json()) as {
      project: { id: string; slug: string; name: string; status: string };
    };
    expect(project.slug).toBe("website-launch");

    // GET /api/spaces/:spaceId/projects
    const listRes = await req(HUMAN_TOKEN, "GET", `/api/spaces/${workshop.id}/projects`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      projects: Array<{ project: { id: string }; openItems: number }>;
    };
    expect(listed.projects.map((p) => p.project.id)).toEqual([project.id]);

    // PATCH /api/projects/:id
    const patchRes = await req(HUMAN_TOKEN, "PATCH", `/api/projects/${project.id}`, {
      status: "paused",
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { project: { status: string } }).project.status).toBe(
      "paused",
    );

    // Create items with and without projectId and filter GET /api/items?projectId=...
    const itemInProj = await req(HUMAN_TOKEN, "POST", "/api/items", {
      spaceId: workshop.id,
      projectId: project.id,
      title: "Update homepage",
    });
    expect(itemInProj.status).toBe(201);
    await req(HUMAN_TOKEN, "POST", "/api/items", {
      spaceId: workshop.id,
      title: "General maintenance",
    });

    const filteredRes = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/items?spaceId=${workshop.id}&projectId=${project.id}`,
    );
    const filtered = (await filteredRes.json()) as { items: Array<{ title: string }> };
    expect(filtered.items.map((i) => i.title)).toEqual(["Update homepage"]);

    const noneRes = await req(
      HUMAN_TOKEN,
      "GET",
      `/api/items?spaceId=${workshop.id}&projectId=none`,
    );
    const none = (await noneRes.json()) as { items: Array<{ title: string }> };
    expect(none.items.map((i) => i.title)).toEqual(["General maintenance"]);

    // GET /api/projects overview includes both Space Project and project Space
    const overviewRes = await req(HUMAN_TOKEN, "GET", "/api/projects?date=2026-12-26");
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      projects: Array<{ space: { id: string }; project?: { id: string } | null }>;
    };
    expect(overview.projects.some((p) => p.project?.id === project.id)).toBe(true);
    expect(overview.projects.some((p) => !p.project && p.space.id === moving.id)).toBe(true);

    // DELETE /api/projects/:id detaches items
    const delRes = await req(HUMAN_TOKEN, "DELETE", `/api/projects/${project.id}`);
    expect(delRes.status).toBe(200);
    expect(
      ((await delRes.json()) as { deleted: boolean; affectedItems: number }).affectedItems,
    ).toBe(1);
  });

  it("enforces per-Space agent permission tiers (Change / Ask / Nothing) and MCP project tools", async () => {
    const { space: openSpace } = core.createSpace({ name: "Workshop", template: "life_area" });
    const { space: askSpace } = core.createSpace({ name: "Finance", template: "life_area" });
    const { space: closedSpace } = core.createSpace({ name: "Private", template: "life_area" });

    // Configure per-Space permission tiers: Workshop=change, Finance=ask, Private=nothing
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

    const secretProj = core.createProject({ spaceId: closedSpace.id, name: "Secret plan" });
    const askProj = core.createProject({ spaceId: askSpace.id, name: "Tax prep" });

    // Direct HTTP: agent cannot read closed Space's projects, cannot call human-only POST/DELETE
    expect((await req(AGENT_TOKEN, "GET", `/api/spaces/${closedSpace.id}/projects`)).status).toBe(
      403,
    );
    expect(
      (
        await req(AGENT_TOKEN, "POST", `/api/spaces/${openSpace.id}/projects`, {
          name: "Bypass",
        })
      ).status,
    ).toBe(403);
    expect((await req(AGENT_TOKEN, "DELETE", `/api/projects/${askProj.id}`)).status).toBe(403);

    // MCP client exercises all project tools & item project integration
    const agent = await connectAgent(await openDataFile(core));
    try {
      // 1. Change tier: create & update project directly
      const created = (await agent.use("create_project", {
        space: "Workshop",
        name: "Website launch",
        targetDate: "2027-01-10",
      })) as { id: string; name: string; status: string };
      expect(created.name).toBe("Website launch");

      const updated = (await agent.use("update_project", {
        project: "Website launch",
        space: "Workshop",
        status: "paused",
      })) as { status: string };
      expect(updated.status).toBe("paused");

      // Re-activate so it shows as active in briefing/context
      await agent.use("update_project", { project: created.id, status: "active" });

      // 2. Ask tier: create_project & update_project transparently become pending proposals
      const queuedCreate = (await agent.use("create_project", {
        space: "Finance",
        name: "Budget audit",
      })) as { status: string; id: string };
      expect(queuedCreate.status).toBe("waiting");
      expect(core.listProjects(askSpace.id).map((p) => p.name)).toEqual(["Tax prep"]);

      const queuedUpdate = (await agent.use("update_project", {
        space: "Finance",
        project: "Tax prep",
        status: "paused",
      })) as { status: string };
      expect(queuedUpdate.status).toBe("waiting");
      expect(core.getProject(askProj.id)?.status).toBe("active");

      // 3. Closed Space isolation: list_projects never leaks Secret plan
      const allListed = (await agent.use("list_projects")) as {
        projects: Array<{ name: string; space?: string }>;
      };
      expect(allListed.projects.map((p) => p.name)).toContain("Website launch");
      expect(allListed.projects.map((p) => p.name)).toContain("Tax prep");
      expect(allListed.projects.map((p) => p.name)).not.toContain("Secret plan");
      expect(await agent.fail("create_project", { space: "Private", name: "Leak test" })).toContain(
        'There is no Space called "Private" that agents can use.',
      );
      expect(await agent.fail("list_items", { project: secretProj.id })).toContain("no project");

      // 4. Item tools with project (infer space, update/clear project, filter by project & "none")
      const itemInProj = (await agent.use("create_item", {
        title: "Polish copy",
        project: "Website launch",
      })) as { id: string; space: string; project: string };
      expect(itemInProj.space).toBe("Workshop");
      expect(itemInProj.project).toBe("Website launch");

      const itemWithoutProj = (await agent.use("create_item", {
        title: "Clean bench",
        space: "Workshop",
      })) as { id: string };

      const onlyProjItems = (await agent.use("list_items", {
        space: "Workshop",
        project: "Website launch",
      })) as { items: Array<{ title: string }> };
      expect(onlyProjItems.items.map((i) => i.title)).toEqual(["Polish copy"]);

      const unassignedItems = (await agent.use("list_items", {
        space: "Workshop",
        project: "none",
      })) as { items: Array<{ title: string }> };
      expect(unassignedItems.items.map((i) => i.title)).toEqual(["Clean bench"]);

      const clearedItem = (await agent.use("update_item", {
        itemIds: [itemInProj.id],
        project: null,
      })) as { project?: string };
      expect(clearedItem.project).toBeUndefined();

      // Re-attach for briefing/context checks
      await agent.use("update_item", {
        itemIds: [itemInProj.id],
        project: "Website launch",
      });

      // 5. Briefing and space context include active projects
      const briefing = (await agent.use("get_briefing")) as {
        spaces: Array<{ name: string; projects?: Array<{ name: string }> }>;
      };
      const workshopBrief = briefing.spaces.find((s) => s.name === "Workshop");
      expect(workshopBrief?.projects?.map((p) => p.name)).toContain("Website launch");

      const ctx = (await agent.use("get_space_context", { space: "Workshop" })) as {
        projects?: Array<{ name: string }>;
      };
      expect(ctx.projects?.map((p) => p.name)).toContain("Website launch");

      // 6. Propose create_project, update_project, delete_project
      const delProposal = (await agent.use("propose_action", {
        action: "delete_project",
        input: { space: "Workshop", project: "Website launch" },
        title: "Delete Website launch project",
      })) as { status: string; id: string };
      expect(delProposal.status).toBe("waiting");

      const createProposal = (await agent.use("propose_action", {
        action: "create_project",
        input: { space: "Workshop", name: "Q3 roadmap" },
        title: "Add Q3 roadmap",
      })) as { status: string };
      expect(createProposal.status).toBe("waiting");

      const updateProposal = (await agent.use("propose_action", {
        action: "update_project",
        input: { space: "Workshop", project: "Website launch", status: "done" },
        title: "Mark Website launch done",
      })) as { status: string };
      expect(updateProposal.status).toBe("waiting");

      // Verify delete did NOT execute yet until human approves
      expect(core.listProjects(openSpace.id).some((p) => p.name === "Website launch")).toBe(true);
      expect(itemWithoutProj.id).toBeTruthy();
    } finally {
      await agent.close();
    }
  });

  it("supports CLI commands: projects, project add/edit/archive/delete, add/edit/list --project", async () => {
    const ws = await openCliWorkspace({ isRunning: true });
    try {
      ws.core.createSpace({ name: "Workshop", template: "life_area" });

      // b4work project add
      const added = await ws.run(runProjectCommand, {
        action: "add",
        target: "Website launch",
        space: "Workshop",
        targetDate: "2027-01-20",
      });
      expect(added.code).toBe(0);
      expect(added.out).toContain("Added project");
      expect(added.out).toContain("Website launch");

      // b4work projects --space Workshop
      const listedProjects = await ws.run(runProjectsCommand, { space: "Workshop" });
      expect(listedProjects.code).toBe(0);
      expect(listedProjects.out).toContain("Website launch");

      // b4work projects (overview)
      const allProjects = await ws.run(runProjectsCommand, {});
      expect(allProjects.code).toBe(0);
      expect(allProjects.out).toContain("Website launch (Workshop)");

      // b4work add --project
      const addItem = await ws.run(runAddCommand, {
        rawText: "Write launch notes",
        projectFlag: "Website launch",
        json: true,
      });
      expect(addItem.code).toBe(0);
      const addedItemJson = JSON.parse(addItem.out) as {
        item: { id: string; projectId: string | null };
      };
      expect(addedItemJson.item.projectId).toBeTruthy();

      // Add a second item without project
      await ws.run(runAddCommand, { rawText: "Sweep shop floor", spaceFlag: "Workshop" });

      // b4work list --project "Website launch" and --project none
      const listInProj = await ws.run(runListCommand, {
        space: "Workshop",
        project: "Website launch",
      });
      expect(listInProj.code).toBe(0);
      expect(listInProj.out).toContain("Write launch notes");
      expect(listInProj.out).not.toContain("Sweep shop floor");

      const listNone = await ws.run(runListCommand, { space: "Workshop", project: "none" });
      expect(listNone.code).toBe(0);
      expect(listNone.out).toContain("Sweep shop floor");
      expect(listNone.out).not.toContain("Write launch notes");

      // b4work edit <id> --clear-project and --project
      const clearProj = await ws.run(runEditCommand, {
        idOrPrefix: addedItemJson.item.id.slice(0, 8),
        clearProject: true,
        json: true,
      });
      expect(clearProj.code).toBe(0);
      expect(
        (JSON.parse(clearProj.out) as { item: { projectId: string | null } }).item.projectId,
      ).toBeNull();

      const setProj = await ws.run(runEditCommand, {
        idOrPrefix: addedItemJson.item.id.slice(0, 8),
        project: "Website launch",
        json: true,
      });
      expect(setProj.code).toBe(0);
      expect(
        (JSON.parse(setProj.out) as { item: { projectId: string | null } }).item.projectId,
      ).toBe(addedItemJson.item.projectId);

      // b4work project edit, archive, delete
      const editProj = await ws.run(runProjectCommand, {
        action: "edit",
        target: "Website launch",
        space: "Workshop",
        status: "paused",
      });
      expect(editProj.code).toBe(0);
      expect(editProj.out).toContain("Paused");

      const archProj = await ws.run(runProjectCommand, {
        action: "archive",
        target: "Website launch",
        space: "Workshop",
      });
      expect(archProj.code).toBe(0);
      expect(archProj.out).toContain("Archived project");

      const delProj = await ws.run(runProjectCommand, {
        action: "delete",
        target: "Website launch",
        space: "Workshop",
      });
      expect(delProj.code).toBe(0);
      expect(delProj.out).toContain("Deleted project");
      expect(delProj.out).toContain("1 item detached");
    } finally {
      await ws.close();
    }
  });

  it("covers PR #235 API/MCP/CLI audit fixes: reorder shape, MCP archive proposal in change-tier Space, CLI --done/--status/--sort, and 100-char cap", async () => {
    const { space: workshop } = core.createSpace({
      name: "Workshop",
      template: "life_area",
    });
    const p1 = core.createProject({
      spaceId: workshop.id,
      name: "Beta Project",
      targetDate: "2027-03-01",
    });
    const p2 = core.createProject({
      spaceId: workshop.id,
      name: "Alpha Project",
      targetDate: "2027-01-15",
    });

    // #8: POST /api/spaces/:spaceId/projects/reorder returns { projects: Project[] } (not double-wrapped)
    const reorderRes = await req(
      HUMAN_TOKEN,
      "POST",
      `/api/spaces/${workshop.id}/projects/reorder`,
      {
        ids: [p2.id, p1.id],
      },
    );
    expect(reorderRes.status).toBe(200);
    const reorderBody = (await reorderRes.json()) as { projects: Array<{ id: string }> };
    expect(Array.isArray(reorderBody.projects)).toBe(true);
    expect(reorderBody.projects.map((p) => p.id)).toEqual([p2.id, p1.id]);

    // #7: b4work_update_project({ archived: true }) queues an approval in a "change"-tier Space (not 403)
    core.setModuleConfig("agents", { globalMode: "enabled" });
    const agent = await connectAgent(await openDataFile(core));
    try {
      const archResult = (await agent.use("update_project", {
        project: "Alpha Project",
        archived: true,
      })) as { id: string; status: string; message: string };
      expect(archResult.status).toBe("waiting");
      expect(archResult.message).toContain("approval");
      expect(core.getProject(p2.id)?.archivedAt).toBeNull();

      // #15a: 101-char project name is rejected cleanly by MCP schema (aligned with 100-char contract)
      await expect(
        agent.use("create_project", {
          space: "Workshop",
          name: "x".repeat(101),
        }),
      ).rejects.toThrow();
    } finally {
      await agent.close();
    }

    // #9 & #15c: CLI `b4work list --done` with >50 open items, custom done `--status`, and `b4work projects --space --sort`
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

      ws.core.createProject({
        spaceId: cliSpace.id,
        name: "Zebra Initiative",
        targetDate: "2027-01-10",
      });
      ws.core.createProject({
        spaceId: cliSpace.id,
        name: "Alpha Initiative",
        targetDate: "2027-05-10",
      });
      const byName = await ws.run(runProjectsCommand, {
        space: "Workshop",
        sort: "name",
        json: true,
      });
      expect(byName.code).toBe(0);
      const byNameJson = JSON.parse(byName.out) as {
        projects: Array<{ project: { name: string } }>;
      };
      expect(byNameJson.projects.map((p) => p.project.name)).toEqual([
        "Alpha Initiative",
        "Zebra Initiative",
      ]);

      const byTarget = await ws.run(runProjectsCommand, {
        space: "Workshop",
        sort: "target",
        json: true,
      });
      expect(byTarget.code).toBe(0);
      const byTargetJson = JSON.parse(byTarget.out) as {
        projects: Array<{ project: { name: string } }>;
      };
      expect(byTargetJson.projects.map((p) => p.project.name)).toEqual([
        "Zebra Initiative",
        "Alpha Initiative",
      ]);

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
        project: "Alpha Initiative",
        promoteSubtasks: true,
        json: true,
      });
      expect(promoteRest.code).toBe(0);
      const promoteJson = JSON.parse(promoteRest.out) as { promotedSubtasks: number };
      expect(promoteJson.promotedSubtasks).toBe(2);
      expect(ws.core.getItem(sub2.id)?.parentId).toBeNull();
      expect(ws.core.getItem(sub3.id)?.parentId).toBeNull();
      expect(ws.core.getItem(sub2.id)?.projectId).toBe(
        ws.core.getItem(checklistParent.id)?.projectId,
      );
      expect(ws.core.getItem(sub3.id)?.projectId).toBe(
        ws.core.getItem(checklistParent.id)?.projectId,
      );
    } finally {
      await ws.close();
    }

    // MCP bulk `parentId: null` promotion works via both `b4work_update_item` and `b4work_propose_action`
    const mcpParent = core.createItem({
      spaceId: workshop.id,
      projectId: p1.id,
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
      expect(core.getItem(mcpSub1.id)?.projectId).toBe(p1.id);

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
