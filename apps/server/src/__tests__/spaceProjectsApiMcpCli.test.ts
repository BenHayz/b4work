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
        "Agents",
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
});
