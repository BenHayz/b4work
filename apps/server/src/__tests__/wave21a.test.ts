import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { inspectWorkspaceHealth, runCalendarExportCommand } from "../cli-commands.ts";
import { loadOrCreateCalendarToken, rotateCalendarToken } from "../security.ts";

describe("Wave 21A Server & v1.3.0 Review Security Regressions", () => {
  it("enforces /api/pages/graph route precedence and human-only /api/page-templates writes", async () => {
    const core = new B4WorkCore(":memory:");
    const app = createApp(core, {
      authToken: "human-token-wave21a-1234567890",
      agentToken: "agent-token-wave21a-1234567890",
      calendarToken: "cal-token-wave21a-1234567890123456",
    });

    try {
      const sp = core.createSpace({
        name: "Docs",
        template: "project",
        repoPath: "/tmp/secret-repo",
      });
      const p1 = core.createPage({
        spaceId: sp.space.id,
        title: "Architecture",
        contentMd: "See [[Runbook]]",
      });
      const p2 = core.createPage({
        spaceId: sp.space.id,
        title: "Runbook",
        contentMd: "Ops steps",
      });

      // 1. GET /api/pages/graph matches graph route (NOT /api/pages/:id!) and redacts zero repoPath
      const graphHuman = await app.request("/api/pages/graph", {
        headers: { authorization: "Bearer human-token-wave21a-1234567890" },
      });
      expect(graphHuman.status).toBe(200);
      const gBody = (await graphHuman.json()) as {
        nodes: Array<{ id: string }>;
        edges: Array<{ source: string; target: string }>;
      };
      expect(gBody.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([p1.id, p2.id]));
      expect(gBody.edges).toEqual([{ source: p1.id, target: p2.id }]);
      expect(JSON.stringify(gBody)).not.toContain("/tmp/secret-repo");

      // Agent token gets 403 on human-only /api/pages/graph and /api/page-templates routes
      const graphAgent = await app.request("/api/pages/graph", {
        headers: { authorization: "Bearer agent-token-wave21a-1234567890" },
      });
      expect(graphAgent.status).toBe(403);

      const agentCreateTpl = await app.request("/api/page-templates", {
        method: "POST",
        headers: {
          authorization: "Bearer agent-token-wave21a-1234567890",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Evil", contentMd: "hi" }),
      });
      expect(agentCreateTpl.status).toBe(403);

      const agentCmdTpl = await app.request("/api/commands/page_templates.create", {
        method: "POST",
        headers: {
          authorization: "Bearer agent-token-wave21a-1234567890",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Evil", contentMd: "hi" }),
      });
      expect(agentCmdTpl.status).toBe(403);

      // Human creates template -> agent GET & DELETE are both refused (403)
      const createRes = await app.request("/api/page-templates", {
        method: "POST",
        headers: {
          authorization: "Bearer human-token-wave21a-1234567890",
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Spec", description: "My spec", contentMd: "# Spec" }),
      });
      expect(createRes.status).toBe(201);
      const { template } = (await createRes.json()) as { template: { id: string; name: string } };
      expect(template.name).toBe("Spec");

      const agentListRes = await app.request("/api/page-templates", {
        headers: { authorization: "Bearer agent-token-wave21a-1234567890" },
      });
      expect(agentListRes.status).toBe(403);

      const agentDeleteRes = await app.request(`/api/page-templates/${template.id}`, {
        method: "DELETE",
        headers: { authorization: "Bearer agent-token-wave21a-1234567890" },
      });
      expect(agentDeleteRes.status).toBe(403);

      // 2. Duplicate ?token= on /api/calendar.ics fails closed (v1.3.0 NF-4)
      const dupTokenRes = await app.request(
        "/api/calendar.ics?token=cal-token-wave21a-1234567890123456&token=bad",
      );
      expect(dupTokenRes.status).toBe(401);
    } finally {
      core.close();
    }
  });

  it("refuses dangling symlinks in token storage, CLI calendar export --out, and reports them in doctor (v1.3.0 SF-3)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-dangling-"));
    try {
      const dbPath = join(dir, "state.sqlite");
      const core = new B4WorkCore(dbPath);
      core.close();

      const calTokenPath = join(dir, "calendar.token");
      symlinkSync(join(dir, "nonexistent-target"), calTokenPath);

      expect(() => loadOrCreateCalendarToken(dbPath)).toThrow(/symbolic link/i);
      expect(() => rotateCalendarToken(dbPath)).toThrow(/symbolic link/i);

      const doctor = inspectWorkspaceHealth(dbPath);
      const calCheck = doctor.checks.find((c) => c.id === "token_calendar");
      expect(calCheck?.status).toBe("warn");
      expect(calCheck?.detail).toMatch(/symbolic link/i);

      const outLink = join(dir, "out.ics");
      symlinkSync(join(dir, "nonexistent-ics"), outLink);
      let errOut = "";
      const code = await runCalendarExportCommand({
        dbPath,
        explicitDbFlag: true,
        outPath: outLink,
        io: {
          stdout: () => {},
          stderr: (s) => {
            errOut += s;
          },
        },
      });
      expect(code).toBe(1);
      expect(errOut).toMatch(/symbolic link/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
