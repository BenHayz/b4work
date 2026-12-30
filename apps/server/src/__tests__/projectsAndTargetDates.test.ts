import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { runTodayCommand } from "../cli-commands.ts";
import { runProjectsCommand, runSpaceCommand } from "../cli-space.ts";
import { openDataFile } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";
import { openCliWorkspace } from "./cliWorkspace.ts";

const HUMAN_TOKEN = "projects-human-token-1234567890";
const AGENT_TOKEN = "projects-agent-token-0987654321";

const at = (dateKey: string, time = "12:00") => new Date(`${dateKey}T${time}:00`);

function firstProjectId(projects?: ReadonlyArray<{ id: string }>): string {
  const first = projects?.[0];
  if (!first) throw new Error("Expected default list on Space");
  return first.id;
}

describe("project target dates & all-projects overview across HTTP, MCP, and CLI (#120)", () => {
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

  it("serves GET /api/projects to humans, rejects agents with 403, and filters promoted projects vs all Spaces", async () => {
    const { space: project, projects: movingLists } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-03-01",
    });
    core.updateProject(firstProjectId(movingLists), { name: "Moving house" });
    const { space: area } = core.createSpace({ name: "Health", template: "life_area" });
    core.createItem({ spaceId: project.id, title: "Book movers" });
    core.createItem({ spaceId: area.id, title: "Annual checkup" });

    // Human GET /api/projects returns promoted Projects by default, or all Spaces + Projects with includeAll=true
    const res = await req(HUMAN_TOKEN, "GET", "/api/projects?date=2026-12-26");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      dateKey: string;
      projects: Array<{
        space: { name: string };
        project?: { name: string } | null;
        targetDate: string | null;
      }>;
    };
    expect(body.dateKey).toBe("2026-12-26");
    expect(body.projects.map((p) => p.project?.name)).toEqual(["Moving house"]);
    expect(body.projects[0]?.targetDate).toBe("2027-03-01");

    const allRes = await req(HUMAN_TOKEN, "GET", "/api/projects?date=2026-12-26&includeAll=true");
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as {
      projects: Array<{ space: { name: string }; project?: { name: string } | null }>;
    };
    expect(
      allBody.projects
        .filter((p) => !p.project)
        .map((p) => p.space.name)
        .sort(),
    ).toEqual(["Health", "Moving house"]);
    expect(allBody.projects.some((p) => p.project?.name === "Moving house")).toBe(true);

    // Scoped agent token is refused on GET /api/projects
    const agentRes = await req(AGENT_TOKEN, "GET", "/api/projects");
    expect(agentRes.status).toBe(403);

    // Setting a targetDate on a life_area Space via HTTP returns 422 VALIDATION
    const badPatch = await req(HUMAN_TOKEN, "PATCH", `/api/spaces/${area.id}`, {
      targetDate: "2027-03-01",
    });
    expect(badPatch.status).toBe(422);
  });

  it("exposes targetDate, progress, upcoming projects, and quiet projects in MCP strictly within agent-enabled Spaces", async () => {
    const { space: openProject, projects: openLists } = core.createSpace({
      name: "Moving house",
      template: "project",
      targetDate: "2027-01-20",
    });
    const movingProj = core.updateProject(firstProjectId(openLists), { name: "Moving house" });
    const { space: closedProject } = core.createSpace({
      name: "Secret project",
      template: "project",
      targetDate: "2027-01-19",
    });

    const doneItem = core.createItem({ spaceId: openProject.id, title: "Sign lease" });
    core.updateItem(doneItem.id, { completedAt: now.toISOString() });
    core.createItem({
      spaceId: openProject.id,
      title: "Return old keys",
      dueAt: "2027-01-25T23:59:59.000Z",
    });
    core.createItem({ spaceId: closedProject.id, title: "Confidential task" });

    // Restrict Agents to Moving house ONLY
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: openProject.id, enabled: true });
    core.setModuleConfig("agents", { spaceId: closedProject.id, enabled: false });

    // Advance 3 weeks to 2027-01-16 (within 7 days of both targets, and both projects are quiet)
    now = at("2027-01-16");

    const agent = await connectAgent(await openDataFile(core));
    try {
      const spaceCtx = await agent.use("get_space_context", { space: "Moving house" });
      expect(spaceCtx).toMatchObject({
        name: "Moving house",
        progress: "1 of 2 done",
        projects: [
          expect.objectContaining({
            name: "Moving house",
            kind: "project",
            targetDate: "2027-01-20",
            progress: "1 of 2 done",
            dueAfterTarget: 1,
          }),
        ],
      });

      const briefing = await agent.use("get_briefing", { week: "this" });
      expect(briefing.spaces).toEqual([
        expect.objectContaining({
          name: "Moving house",
          progress: "1 of 2 done",
        }),
      ]);
      expect(briefing.upcomingProjects).toEqual([
        expect.objectContaining({
          project: "Moving house",
          space: "Moving house",
          targetDate: "2027-01-20",
          progress: "1 of 2 done",
          openItems: 1,
          dueAfterTarget: 1,
        }),
      ]);
      expect(briefing.weeklyReview.quietProjects).toEqual([
        expect.objectContaining({
          project: "Moving house",
          space: "Moving house",
          openItems: 1,
          progress: "1 of 2 done",
          targetDate: "2027-01-20",
        }),
      ]);
      // Closed Space never leaks anywhere in briefing
      expect(JSON.stringify(briefing)).not.toContain("Secret project");
      expect(JSON.stringify(briefing)).not.toContain("2027-01-19");

      // weekly_review MCP prompt mentions stalled projects
      const prompt = await agent.client.getPrompt({ name: "weekly_review", arguments: {} });
      const promptText = prompt.messages
        .map((m) => (m.content.type === "text" ? m.content.text : ""))
        .join("\n");
      expect(promptText).toContain("projects that have stood still");

      // Agents can propose updating a project's targetDate, applied only after human approval
      const proposed = await agent.use("propose_action", {
        action: "update_project",
        input: { space: "Moving house", project: "Moving house", targetDate: "2027-02-01" },
        title: "Move target date to Feb 1",
      });
      expect(proposed.id).toBeTruthy();
      const pendingRes = await req(HUMAN_TOKEN, "GET", "/api/proposals?status=pending");
      expect(pendingRes.status).toBe(200);
      const { proposals, diffs } = (await pendingRes.json()) as {
        proposals: Array<{ id: string }>;
        diffs: Record<
          string,
          { fields: Array<{ field: string; label: string; before: unknown; after: unknown }> }
        >;
      };
      expect(proposals).toHaveLength(1);
      const pendingProposal = proposals[0];
      if (!pendingProposal) throw new Error("Expected pending proposal");
      expect(diffs[pendingProposal.id]?.fields).toContainEqual({
        field: "targetDate",
        label: "Target date",
        before: "2027-01-20",
        after: "2027-02-01",
      });
      const approveRes = await req(
        HUMAN_TOKEN,
        "POST",
        `/api/proposals/${pendingProposal.id}/approve`,
      );
      expect(approveRes.status).toBe(200);
      expect(core.getProject(movingProj.id)?.targetDate).toBe("2027-02-01");
    } finally {
      await agent.close();
    }
  });

  it("supports target dates and all-projects listing in CLI commands", async () => {
    const workspace = await openCliWorkspace({ isRunning: true });
    try {
      const { space: project, projects: movingLists } = workspace.core.createSpace({
        name: "Moving house",
        template: "project",
      });
      workspace.core.updateProject(firstProjectId(movingLists), {
        name: "Moving house",
        kind: "project",
        targetDate: "2026-12-25",
      });
      workspace.core.createSpace({ name: "Health", template: "life_area" });
      workspace.core.createItem({
        spaceId: project.id,
        title: "Pack kitchen",
        dueAt: "2026-12-28T23:59:59.000Z",
      });
      const done = workspace.core.createItem({ spaceId: project.id, title: "Sign lease" });
      workspace.core.updateItem(done.id, { completedAt: workspace.core.nowIso() });

      // b4work today includes upcoming project target date (within 7 days of 2026-12-22)
      const todayRes = await workspace.run(runTodayCommand, {
        dateKey: "2026-12-22",
      });
      expect(todayRes.code).toBe(0);
      expect(todayRes.out).toContain("Projects (1)");
      expect(todayRes.out).toContain("Moving house");

      // b4work projects lists promoted projects only by default, and all Spaces with --all
      const projRes = await workspace.run(runProjectsCommand, {});
      expect(projRes.code).toBe(0);
      expect(projRes.out).toContain("Projects (1)");
      expect(projRes.out).toContain("Moving house");
      expect(projRes.out).not.toContain("Health");

      const allRes = await workspace.run(runProjectsCommand, { includeAll: true });
      expect(allRes.code).toBe(0);
      expect(allRes.out).toContain("Spaces (3)");
      expect(allRes.out).toContain("Health");

      // b4work space still renders Space overview cleanly
      const spaceRes = await workspace.run(runSpaceCommand, { space: "Moving house" });
      expect(spaceRes.code).toBe(0);
      expect(spaceRes.out).toContain("Moving house");
    } finally {
      await workspace.close();
    }
  });
});
