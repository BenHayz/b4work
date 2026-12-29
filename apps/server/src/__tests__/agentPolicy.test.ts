import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore, CommandRegistry } from "@b4work/core";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_COMMAND_IDS, AGENT_ROUTES } from "../agentPolicy.ts";
import { canAgentSeeEntity } from "../agentScope.ts";
import { createApp } from "../app.ts";
import { probeDaemon } from "../daemonDiscovery.ts";
import { buildEmailAgentPrompt } from "../emailAgent.ts";
import { connectToDaemon } from "../mcp/api.ts";
import { connectAgent } from "./agent.ts";

const HUMAN_TOKEN = "agent-policy-human-token-1234567890";
const AGENT_TOKEN = "agent-policy-agent-token-0987654321";

describe("scoped agent token policy", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    app = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
  });

  afterEach(() => {
    core.close();
  });

  function request(token: string, method: string, path: string, body?: unknown) {
    const hasBody = method !== "GET" && method !== "DELETE";
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
    });
  }

  function registeredApiRoutes(): string[] {
    return app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`);
  }

  it("only lists routes and commands that exist, and never a delete", () => {
    const registered = new Set(registeredApiRoutes());
    const registry = new CommandRegistry(core);

    expect([...AGENT_ROUTES].filter((route) => !registered.has(route))).toEqual([]);
    expect([...AGENT_COMMAND_IDS].filter((id) => !registry.hasCommand(id))).toEqual([]);

    expect([...AGENT_ROUTES].filter((route) => route.startsWith("DELETE "))).toEqual([]);
    expect([...AGENT_COMMAND_IDS].filter((id) => id.includes("delete"))).toEqual([]);
  });

  it("refuses every route and command that is not listed", async () => {
    const unlisted = registeredApiRoutes().filter((route) => !AGENT_ROUTES.has(route));
    expect(unlisted.length).toBeGreaterThan(50);
    for (const route of unlisted) {
      const [method = "", pattern = ""] = route.split(" ");
      // The login route takes the human token in its body instead of an Authorization header.
      if (pattern === "/api/auth/session") continue;
      const res = await request(AGENT_TOKEN, method, pattern.replace(/:[^/]+/g, "x"));
      expect(res.status, route).toBe(403);
      expect(await res.json(), route).toMatchObject({ code: "FORBIDDEN" });
    }

    const commands = new CommandRegistry(core).listActiveCommands().map((cmd) => cmd.id);
    const unlistedCommands = commands.filter((id) => !AGENT_COMMAND_IDS.has(id));
    expect(unlistedCommands.length).toBeGreaterThan(30);
    for (const id of unlistedCommands) {
      const res = await request(AGENT_TOKEN, "POST", `/api/commands/${id}`);
      expect(res.status, id).toBe(403);
    }
  });

  it("refuses lookalike paths: unknown routes, trailing slashes, and encoded command IDs", async () => {
    for (const path of [
      "/api/not-a-route",
      "/api/backups/",
      "/api//backups",
      "/api/%62ackups",
      "/api/items/../backups",
    ]) {
      expect((await request(AGENT_TOKEN, "GET", path)).status, path).toBe(403);
    }
    for (const id of ["items%2Edelete", "items.delete%00", "%ZZ", "nope.nope"]) {
      expect((await request(AGENT_TOKEN, "POST", `/api/commands/${id}`)).status, id).toBe(403);
    }
  });

  it("lets agents past the policy on every listed route", async () => {
    for (const route of AGENT_ROUTES) {
      const [method = "", pattern = ""] = route.split(" ");
      if (pattern === "/api/commands/:commandId") continue;
      const res = await request(AGENT_TOKEN, method, pattern.replace(/:[^/]+/g, "x"));
      expect(await res.text(), route).not.toContain('"FORBIDDEN"');
    }
  });

  it("blocks deleted Trash items and old page revisions from every agent route", async () => {
    const space = core.createSpace({ name: "Website", template: "project" }).space;
    const item = core.createItem({
      spaceId: space.id,
      title: "Secret item",
      description: "private tulip-5678",
    });
    core.deleteItem(item.id);

    const page = core.createPage({
      spaceId: space.id,
      title: "Release plan",
      contentMd: "tulip-9999 secret",
    });
    core.updatePage(page.id, { contentMd: "Public notes" });

    // Removed history/revision/event endpoints refuse agents with 403 and never leak deleted/old text
    for (const path of [
      "/api/events",
      "/api/events?limit=50",
      `/api/pages/${page.id}/revisions`,
      `/api/pages/${page.id}`,
      "/api/batches",
      "/api/stream",
      "/api/trash",
      "/api/history",
    ]) {
      const res = await request(AGENT_TOKEN, "GET", path);
      expect(res.status, path).toBe(403);
      const text = await res.text();
      expect(text, path).not.toContain("tulip-5678");
      expect(text, path).not.toContain("tulip-9999");
    }

    // Reachable read endpoints never leak deleted Trash items or old page revisions either
    const bootRes = await request(AGENT_TOKEN, "GET", "/api/bootstrap");
    expect(bootRes.status).toBe(200);
    const bootText = await bootRes.text();
    expect(bootText).not.toContain("tulip-5678");
    expect(bootText).not.toContain("tulip-9999");
    expect((JSON.parse(bootText) as { recentEvents: unknown[] }).recentEvents).toEqual([]);

    const deletedItemRes = await request(AGENT_TOKEN, "GET", `/api/items/${item.id}`);
    expect(deletedItemRes.status).toBe(404);
    expect(await deletedItemRes.text()).not.toContain("tulip-5678");

    const deletedTimelineRes = await request(AGENT_TOKEN, "GET", `/api/items/${item.id}/timeline`);
    expect(deletedTimelineRes.status).toBe(404);
    expect(await deletedTimelineRes.text()).not.toContain("tulip-5678");

    const pagesRes = await request(AGENT_TOKEN, "GET", "/api/pages?includeContent=true");
    expect(pagesRes.status).toBe(200);
    expect(await pagesRes.text()).not.toContain("tulip-9999");

    const searchRes = await request(AGENT_TOKEN, "GET", "/api/search?q=tulip");
    expect(searchRes.status).toBe(200);
    expect(await searchRes.json()).toMatchObject({ results: [] });
  });

  it("exercises every route in AGENT_ROUTES and every command in AGENT_COMMAND_IDS through real MCP tools", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "b4work-agent-coverage-"));
    const filesDir = join(tempDir, "files");
    const workDir = join(tempDir, "work");
    mkdirSync(workDir, { recursive: true });
    const fileToUpload = join(workDir, "notes.txt");
    writeFileSync(fileToUpload, "hello from workspace");
    const covCore = new B4WorkCore(":memory:", { filesDir });

    const covApp = createApp(covCore, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      gitRunner: async (cwd, args) => {
        if (args[0] === "rev-parse") return { stdout: `${cwd}\n`, stderr: "", exitCode: 0 };
        if (args[0] === "config") return { stdout: "", stderr: "", exitCode: 1 };
        if (args[0] === "status") {
          return { stdout: "# branch.head main\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    // Build an exact route-pattern matcher from the app's own registered routes
    const routeMatcher = new Hono();
    for (const r of covApp.routes) {
      if (r.method !== "ALL") {
        routeMatcher.on(r.method, r.path, (c) => c.text(`${r.method} ${r.path}`));
      }
    }

    const hitRoutes = new Set<string>();
    const hitCommands = new Set<string>();
    const baseUrl = "http://127.0.0.1:1";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const url = new URL(rawUrl);
        const method = (init?.method ?? "GET").toUpperCase();
        const res = await covApp.request(`${url.pathname}${url.search}`, init);
        expect(res.ok, `${method} ${url.pathname} returned ${res.status}`).toBe(true);
        const matchRes = await routeMatcher.request(url.pathname, { method });
        expect(matchRes.ok, `Unmatched route: ${method} ${url.pathname}`).toBe(true);
        const routeKey = await matchRes.text();
        hitRoutes.add(routeKey);
        if (routeKey === "POST /api/commands/:commandId") {
          hitCommands.add(decodeURIComponent(url.pathname.slice("/api/commands/".length)));
        }
        return res;
      });

    try {
      // Seed workspace with every feature enabled so all MCP tools & branches execute cleanly
      for (const mod of [
        "agents",
        "pages",
        "habits",
        "cycles",
        "custom_fields",
        "today",
        "intake",
        "board",
      ] as const) {
        covCore.setModuleConfig(mod, { globalMode: "enabled" });
      }
      const { space } = covCore.createSpace({
        name: "Product",
        template: "project",
        repoPath: workDir,
      });
      covCore.setModuleConfig("habits", { spaceId: space.id, enabled: true });
      covCore.createSpaceItemTemplate({
        spaceId: space.id,
        name: "Bug",
        title: "Fix bug",
        subtasks: ["Reproduce"],
      });
      covCore.createLabel({ spaceId: space.id, name: "backend", color: "#3b82f6" });
      covCore.createCycle({
        spaceId: space.id,
        name: "Sprint 1",
        startDate: "2026-12-21",
        endDate: "2026-12-27",
      });
      covCore.createHabit({ spaceId: space.id, title: "Review PRs", targetPerWeek: 5 });
      covCore.createSmartView({
        name: "Open Product",
        filter: {
          spaceId: space.id,
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });
      const repeating = covCore.createItem({
        spaceId: space.id,
        title: "Weekly standup",
        scheduledFor: "2026-12-24",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const seeded = covCore.createItem({ spaceId: space.id, title: "Seeded task" });
      const linkedPage = covCore.createPage({
        spaceId: space.id,
        title: "Overview",
        contentMd: "Overview notes",
      });

      // 1. Daemon health probe (as mcp-entry.ts does before connecting)
      const probe = await probeDaemon(baseUrl, AGENT_TOKEN);
      expect(probe.status).toBe("ok");

      // 2. Connect real MCP client over instrumented AgentApi
      const api = connectToDaemon(baseUrl, AGENT_TOKEN);
      const agent = await connectAgent(api, { filesDir, roots: [workDir] });
      const calledTools = new Set<string>();
      const callTool = async (name: string, input: Record<string, unknown> = {}) => {
        calledTools.add(`b4work_${name}`);
        return agent.use(name, input);
      };

      try {
        const { tools } = await agent.client.listTools();

        // Reading tools
        await callTool("get_briefing");
        await callTool("get_briefing", { week: "last" });
        await callTool("get_space_context", { space: "Product" });
        const createdProject = (await callTool("create_project", {
          space: "Product",
          name: "Website launch",
        })) as { id: string };
        await callTool("list_projects", { space: "Product" });
        await callTool("update_project", {
          project: createdProject.id,
          status: "paused",
        });
        await callTool("list_items", { space: "Product" });
        await callTool("list_items", { view: "Open Product" });
        await callTool("search", { query: "Seeded" });
        await callTool("get_item", { itemId: seeded.id, history: true });
        await callTool("list_habits", {
          space: "Product",
          from: "2026-12-21",
          to: "2026-12-27",
        });
        await callTool("log_habit", {
          habitId: "Review PRs",
          space: "Product",
          date: "2026-12-24",
          done: true,
        });

        // Item mutations: create, create_plan, duplicate, instantiate_template, update, bulk_update, skip_occurrence, add_comment
        const created = (await callTool("create_item", {
          space: "Product",
          title: "Fresh task",
        })) as { id: string };
        await callTool("create_item", {
          space: "Product",
          items: [
            { key: "p1", title: "Plan step 1" },
            { title: "Plan step 2", blockedBy: ["p1"], subtasks: ["Check details"] },
          ],
        });
        const copied = (await callTool("create_item", {
          copyOf: created.id,
          title: "Copied task",
        })) as { id: string };
        await callTool("create_item", { space: "Product", template: "Bug", title: "Login bug" });
        await callTool("update_item", { itemIds: [created.id], priority: "high" });
        await callTool("update_item", { itemIds: [created.id, copied.id], priority: "medium" });
        await callTool("update_item", { itemIds: [repeating.id], skipOccurrence: true });
        await callTool("add_comment", { itemId: created.id, text: "Checked everything." });

        // Work lifecycle tools
        await callTool("start_work", { itemId: created.id, note: "Starting now" });
        await callTool("ask_human", { itemId: created.id, question: "Ship today?" });
        await callTool("finish_work", { itemId: created.id, summary: "Ready to review" });

        // Pages tools: create, update, daily log, list, get (with backlinks)
        const written = (await callTool("write_page", {
          space: "Product",
          title: "Design doc",
          text: `Links to [[${linkedPage.title}]]`,
        })) as { id: string };
        await callTool("write_page", { pageId: written.id, text: "More details" });
        await callTool("write_page", { dailyLog: "2026-12-24", text: "Wrapped up sprint" });
        await callTool("list_pages", { space: "Product" });
        await callTool("get_page", { pageId: written.id });

        // Files tools
        const addedFile = (await callTool("add_file", { path: fileToUpload })) as {
          markdown: string;
        };
        const addressMatch = /\/files\/[^\s)]+/.exec(addedFile.markdown);
        expect(addressMatch).not.toBeNull();
        await callTool("get_file", { address: addressMatch?.[0] ?? "" });

        // Proposals tools
        await callTool("propose_action", {
          action: "delete_items",
          input: { itemIds: [copied.id] },
          title: "Delete copied task",
        });
        await callTool("list_proposals");

        // Undo tool
        await callTool("undo_batch");

        // MCP resources stay strictly within the same route allowlist
        for (const uri of [
          "b4work://briefing",
          "b4work://spaces/product",
          `b4work://items/${seeded.id}`,
        ]) {
          const resource = await agent.client.readResource({ uri });
          expect(resource.contents.length, uri).toBeGreaterThan(0);
        }

        // Every tool named in the email-agent prompt is registered and covered above
        const emailPrompt = buildEmailAgentPrompt(
          { id: 1, item: seeded, note: null, isRewritten: false },
          "Done",
        );
        const emailTools = [...new Set(emailPrompt.match(/\bb4work_[a-z_]+\b/g) ?? [])];
        expect(emailTools.length).toBeGreaterThan(0);
        expect(emailTools.filter((name) => !calledTools.has(name))).toEqual([]);

        // Guard 1: Every registered MCP tool was exercised
        const uncalledTools = tools.map((t) => t.name).filter((name) => !calledTools.has(name));
        expect(uncalledTools, "Uncalled MCP tools in coverage test").toEqual([]);

        // Guard 2: AGENT_ROUTES has ZERO unexercised routes (exact parity!)
        const unusedRoutes = [...AGENT_ROUTES].filter((route) => !hitRoutes.has(route));
        const extraRoutes = [...hitRoutes].filter((route) => !AGENT_ROUTES.has(route));
        expect(unusedRoutes, "Routes in AGENT_ROUTES never called by any MCP tool").toEqual([]);
        expect(extraRoutes, "Routes called by MCP tools missing from AGENT_ROUTES").toEqual([]);

        // Guard 3: AGENT_COMMAND_IDS has ZERO unexercised commands (exact parity!)
        const unusedCommands = [...AGENT_COMMAND_IDS].filter((id) => !hitCommands.has(id));
        const extraCommands = [...hitCommands].filter((id) => !AGENT_COMMAND_IDS.has(id));
        expect(
          unusedCommands,
          "Commands in AGENT_COMMAND_IDS never called by any MCP tool",
        ).toEqual([]);
        expect(
          extraCommands,
          "Commands called by MCP tools missing from AGENT_COMMAND_IDS",
        ).toEqual([]);
      } finally {
        await agent.close();
      }
    } finally {
      fetchSpy.mockRestore();
      covCore.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("makes agents propose deletes, which only happen once a human approves", async () => {
    const space = core.createSpace({ name: "Launch", template: "project" }).space;
    const targets = {
      "items.delete": {
        id: core.createItem({ title: "Ship it", spaceId: space.id }).id,
        path: (id: string) => `/api/items/${id}`,
        exists: (id: string) => core.getItem(id) !== null,
      },
      "pages.delete": {
        id: core.createPage({ title: "Launch notes", spaceId: space.id }).id,
        path: (id: string) => `/api/pages/${id}`,
        exists: (id: string) => core.getPage(id) !== null,
      },
      "habits.delete": {
        id: core.createHabit({ title: "Stretch" }).id,
        path: (id: string) => `/api/habits/${id}`,
        exists: (id: string) => core.listHabits().some((h) => h.habit.id === id),
      },
      "cycles.delete": {
        id: core.createCycle({
          spaceId: space.id,
          name: "Week 1",
          startDate: "2026-12-21",
          endDate: "2026-12-27",
        }).id,
        path: (id: string) => `/api/spaces/${space.id}/cycles/${id}`,
        exists: (id: string) => core.getCycle(id) !== null,
      },
      "fields.delete_definition": {
        id: core.createFieldDefinition({ spaceId: space.id, label: "Budget", type: "number" }).id,
        path: (id: string) => `/api/spaces/${space.id}/fields/${id}`,
        exists: (id: string) => core.getFieldDefinition(id) !== null,
      },
    };

    for (const [commandId, target] of Object.entries(targets)) {
      expect(target.exists(target.id), commandId).toBe(true);

      const viaRoute = await request(AGENT_TOKEN, "DELETE", target.path(target.id));
      expect(viaRoute.status, commandId).toBe(403);
      expect(((await viaRoute.json()) as { error: string }).error).toContain("/api/proposals");

      const viaCommand = await request(AGENT_TOKEN, "POST", `/api/commands/${commandId}`, {
        id: target.id,
      });
      expect(viaCommand.status, commandId).toBe(403);
      expect(((await viaCommand.json()) as { error: string }).error).toContain(
        "b4work_propose_action",
      );
      expect(target.exists(target.id), commandId).toBe(true);

      const queued = await request(AGENT_TOKEN, "POST", "/api/proposals", {
        commandId,
        title: `Run ${commandId}`,
        payload: { id: target.id },
      });
      expect(queued.status, commandId).toBe(201);
      const { proposal } = (await queued.json()) as { proposal: { id: string; status: string } };
      expect(proposal.status, commandId).toBe("pending");
      expect(target.exists(target.id), commandId).toBe(true);

      const approved = await request(HUMAN_TOKEN, "POST", `/api/proposals/${proposal.id}/approve`);
      expect(approved.status, commandId).toBe(200);
      expect(target.exists(target.id), commandId).toBe(false);
    }
  });

  it("leaves the human token unrestricted", async () => {
    const item = core.createItem({ title: "Mine to delete" });
    expect((await request(HUMAN_TOKEN, "DELETE", `/api/items/${item.id}`)).status).toBe(200);
    expect((await request(HUMAN_TOKEN, "GET", "/api/routines")).status).toBe(200);
  });

  describe("agents module gating", () => {
    it("blocks all agent read and write routes when Agents is disabled, while keeping /api/health and human token working", async () => {
      const space = core.createSpace({ name: "Website", template: "project" }).space;
      const item = core.createItem({ spaceId: space.id, title: "Fix header" });
      const page = core.createPage({
        spaceId: space.id,
        title: "Plan",
        contentMd: "Details",
      });
      core.setModuleConfig("agents", { globalMode: "disabled" });

      // Health stays readable so MCP clients discover that Agents is off
      const health = await request(AGENT_TOKEN, "GET", "/api/health");
      expect(health.status).toBe(200);
      const healthJson = (await health.json()) as { nonDisabledModules: string[] };
      expect(healthJson.nonDisabledModules).not.toContain("agents");

      const blocked: Array<[string, string, unknown?]> = [
        ["GET", "/api/bootstrap"],
        ["GET", "/api/spaces"],
        ["GET", `/api/spaces/${space.id}/overview`],
        ["GET", "/api/items"],
        ["GET", `/api/items/${item.id}`],
        ["GET", "/api/search?q=header"],
        ["GET", "/api/pages"],
        ["GET", `/api/pages/${page.id}/backlinks`],
        ["GET", "/api/today"],
        ["POST", "/api/commands/items.create", { spaceId: space.id, title: "Blocked" }],
        ["POST", "/api/commands/items.update", { id: item.id, priority: "urgent" }],
        ["POST", "/api/commands/items.add_comment", { itemId: item.id, body: "Hi" }],
        ["POST", "/api/commands/pages.create", { spaceId: space.id, title: "Blocked page" }],
        ["POST", "/api/commands/pages.update", { id: page.id, title: "Edited" }],
        [
          "POST",
          "/api/proposals",
          { commandId: "items.delete", title: "Delete", payload: { id: item.id } },
        ],
      ];

      for (const [method, path, body] of blocked) {
        const res = await request(AGENT_TOKEN, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json(), `${method} ${path}`).toMatchObject({
          code: "MODULE_DISABLED",
          error: "Agents are switched off in B4Work.",
        });
      }

      // Human token continues working normally
      expect((await request(HUMAN_TOKEN, "GET", `/api/items/${item.id}`)).status).toBe(200);
      expect(
        (await request(HUMAN_TOKEN, "PATCH", `/api/items/${item.id}`, { priority: "high" })).status,
      ).toBe(200);
    });

    it("enforces per_space gating on agent reads, search, writes, comments, pages, and cross-Space moves", async () => {
      const work = core.createSpace({ name: "Website", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "life_area" }).space;
      const workItem = core.createItem({ spaceId: work.id, title: "Build nav" });
      const bookItem = core.createItem({ spaceId: books.id, title: "Read Foundation" });
      const personalItem = core.createItem({ title: "Buy bread" });
      const workPage = core.createPage({ spaceId: work.id, title: "Nav notes", contentMd: "nav" });
      const bookPage = core.createPage({
        spaceId: books.id,
        title: "Book list",
        contentMd: "Foundation",
      });
      const personalPage = core.createPage({ title: "Journal", contentMd: "bread" });

      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: work.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: books.id, enabled: false });

      // Cross-Space lists and search only return Website
      const spacesRes = (await (await request(AGENT_TOKEN, "GET", "/api/spaces")).json()) as {
        spaces: Array<{ space: { id: string } }>;
      };
      expect(spacesRes.spaces.map((s) => s.space.id)).toEqual([work.id]);

      const itemsRes = (await (await request(AGENT_TOKEN, "GET", "/api/items")).json()) as {
        items: Array<{ id: string }>;
        total: number;
      };
      expect(itemsRes.items.map((i) => i.id)).toEqual([workItem.id]);
      expect(itemsRes.total).toBe(1);

      const pagesRes = (await (await request(AGENT_TOKEN, "GET", "/api/pages")).json()) as {
        pages: Array<{ id: string }>;
        total: number;
      };
      expect(pagesRes.pages.map((p) => p.id)).toEqual([workPage.id]);
      expect(pagesRes.total).toBe(1);

      const searchBooks = (await (
        await request(AGENT_TOKEN, "GET", "/api/search?q=Foundation")
      ).json()) as { results: unknown[] };
      expect(searchBooks.results).toEqual([]);
      const searchPersonal = (await (
        await request(AGENT_TOKEN, "GET", "/api/search?q=bread")
      ).json()) as { results: unknown[] };
      expect(searchPersonal.results).toEqual([]);

      // Direct reads in Books or personal scope fail closed with clear plain-word messages
      const bookOverview = await request(AGENT_TOKEN, "GET", `/api/spaces/${books.id}/overview`);
      expect(bookOverview.status).toBe(403);
      expect(await bookOverview.json()).toMatchObject({
        code: "MODULE_DISABLED",
        error: "Agents are switched off in Books.",
      });

      for (const [method, path, body, expectedError] of [
        ["GET", `/api/items/${bookItem.id}`, undefined, "Agents are switched off in Books."],
        ["GET", `/api/focus/item/${bookItem.id}`, undefined, "Agents are switched off in Books."],
        [
          "GET",
          `/api/pages/${bookPage.id}/backlinks`,
          undefined,
          "Agents are switched off in Books.",
        ],
        [
          "GET",
          `/api/items/${personalItem.id}`,
          undefined,
          "Agents are only turned on in chosen Spaces, not outside of Spaces.",
        ],
        [
          "GET",
          `/api/focus/item/${personalItem.id}`,
          undefined,
          "Agents are only turned on in chosen Spaces, not outside of Spaces.",
        ],
        [
          "GET",
          `/api/pages/${personalPage.id}/backlinks`,
          undefined,
          "Agents are only turned on in chosen Spaces, not outside of Spaces.",
        ],
        [
          "POST",
          "/api/commands/items.create",
          { spaceId: books.id, title: "Sneaky" },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/commands/items.create",
          { title: "Personal sneaky" },
          "Agents are only turned on in chosen Spaces, not outside of Spaces.",
        ],
        [
          "POST",
          "/api/commands/items.update",
          { id: bookItem.id, priority: "urgent" },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/commands/items.update",
          { id: bookItem.id, spaceId: work.id },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/commands/items.update",
          { id: workItem.id, spaceId: books.id },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/commands/items.bulk_update",
          { ids: [workItem.id, bookItem.id], patch: { priority: "high" } },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/commands/items.add_comment",
          { itemId: bookItem.id, body: "Comment" },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/commands/pages.update",
          { id: bookPage.id, title: "Hacked" },
          "Agents are switched off in Books.",
        ],
        [
          "POST",
          "/api/proposals",
          { commandId: "items.delete", title: "Delete book", payload: { id: bookItem.id } },
          "Agents are switched off in Books.",
        ],
      ] as const) {
        const res = await request(AGENT_TOKEN, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json(), `${method} ${path}`).toMatchObject({
          code: "MODULE_DISABLED",
          error: expectedError,
        });
      }

      // Allowed Space still works cleanly for reads, writes, comments, and pages
      expect(
        (
          await request(AGENT_TOKEN, "POST", "/api/commands/items.update", {
            id: workItem.id,
            priority: "high",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request(AGENT_TOKEN, "POST", "/api/commands/items.add_comment", {
            itemId: workItem.id,
            body: "Done",
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await request(AGENT_TOKEN, "POST", "/api/commands/pages.update", {
            id: workPage.id,
            title: "Nav spec",
          })
        ).status,
      ).toBe(200);

      // Bulk update across two agent-enabled Spaces in per_space mode succeeds
      const appSpace = core.createSpace({ name: "App", template: "project" }).space;
      core.setModuleConfig("agents", { spaceId: appSpace.id, enabled: true });
      const appItem = core.createItem({ spaceId: appSpace.id, title: "Build sidebar" });
      expect(
        (
          await request(AGENT_TOKEN, "POST", "/api/commands/items.bulk_update", {
            ids: [workItem.id, appItem.id],
            patch: { priority: "medium" },
          })
        ).status,
      ).toBe(200);
    });

    it("blocks a Space where Agents is turned off even when global mode is enabled", async () => {
      const work = core.createSpace({ name: "Website", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "life_area" }).space;
      core.setModuleConfig("agents", { globalMode: "enabled" });
      core.setModuleConfig("agents", { spaceId: books.id, enabled: false });

      const bookItem = core.createItem({ spaceId: books.id, title: "Read Dune" });
      const personalItem = core.createItem({ title: "Buy milk" });
      core.createItem({ spaceId: work.id, title: "Fix menu" });

      // Personal items and Website are visible, Books is hidden
      const itemsRes = (await (await request(AGENT_TOKEN, "GET", "/api/items")).json()) as {
        items: Array<{ title: string }>;
      };
      expect(itemsRes.items.map((i) => i.title).sort()).toEqual(["Buy milk", "Fix menu"]);

      // Updating personal item works; updating Books item is refused
      expect(
        (
          await request(AGENT_TOKEN, "POST", "/api/commands/items.update", {
            id: personalItem.id,
            priority: "low",
          })
        ).status,
      ).toBe(200);
      const bookEdit = await request(AGENT_TOKEN, "POST", "/api/commands/items.update", {
        id: bookItem.id,
        priority: "high",
      });
      expect(bookEdit.status).toBe(403);
      expect(await bookEdit.json()).toMatchObject({
        code: "MODULE_DISABLED",
        error: "Agents are switched off in Books.",
      });
    });

    it("blocks cross-Space move theft out of a disabled Space on direct habit routes and POST /api/proposals", async () => {
      const work = core.createSpace({ name: "Website", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "life_area" }).space;
      core.setModuleConfig("habits", { globalMode: "enabled" });
      core.setModuleConfig("habits", { spaceId: work.id, enabled: true });
      core.setModuleConfig("habits", { spaceId: books.id, enabled: true });
      core.setModuleConfig("pages", { globalMode: "enabled" });
      core.setModuleConfig("pages", { spaceId: work.id, enabled: true });
      core.setModuleConfig("pages", { spaceId: books.id, enabled: true });

      const bookItem = core.createItem({ spaceId: books.id, title: "Read Hyperion" });
      const bookPage = core.createPage({
        spaceId: books.id,
        title: "Book club notes",
        contentMd: "Hyperion",
      });
      const bookHabit = core.createHabit({ spaceId: books.id, title: "Read 20 pages" });

      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: work.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: books.id, enabled: false });

      // Direct habit mutations are blocked outright by policy (agents must propose habit edits)
      for (const [method, path, body] of [
        ["PATCH", `/api/habits/${bookHabit.id}`, { spaceId: work.id, title: "Stolen habit" }],
        [
          "POST",
          "/api/commands/habits.update",
          { id: bookHabit.id, spaceId: work.id, title: "Stolen habit" },
        ],
      ] as const) {
        const res = await request(AGENT_TOKEN, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json(), `${method} ${path}`).toMatchObject({ code: "FORBIDDEN" });
      }

      // Proposals trying to move items, pages, or habits out of a disabled Space fail closed
      for (const [method, path, body] of [
        [
          "POST",
          "/api/proposals",
          {
            commandId: "items.update",
            title: "Steal item",
            payload: { id: bookItem.id, spaceId: work.id },
          },
        ],
        [
          "POST",
          "/api/proposals",
          {
            commandId: "pages.update",
            title: "Steal page",
            payload: { id: bookPage.id, spaceId: work.id },
          },
        ],
        [
          "POST",
          "/api/proposals",
          {
            commandId: "habits.update",
            title: "Steal habit",
            payload: { id: bookHabit.id, spaceId: work.id },
          },
        ],
        [
          "POST",
          "/api/proposals",
          {
            commandId: "intake.triage",
            title: "Triage steal",
            payload: { id: bookItem.id, spaceId: work.id },
          },
        ],
      ] as const) {
        const res = await request(AGENT_TOKEN, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json(), `${method} ${path}`).toMatchObject({
          code: "MODULE_DISABLED",
          error: "Agents are switched off in Books.",
        });
      }

      // Direct core habit methods also fail closed for agent actors (defense in depth)
      const agentOpts = { actor: { type: "agent" as const, id: "codex" } };
      expect(() =>
        core.createHabit({ spaceId: books.id, title: "Blocked habit" }, agentOpts),
      ).toThrow("Agents are switched off in Books.");
      expect(() => core.updateHabit(bookHabit.id, { spaceId: work.id }, agentOpts)).toThrow(
        "Agents are switched off in Books.",
      );
      expect(() =>
        core.logHabit({ habitId: bookHabit.id, dateKey: "2026-12-25", completed: true }, agentOpts),
      ).toThrow("Agents are switched off in Books.");

      // Habit stayed untouched in Books and zero proposals were queued
      expect(core.getHabit(bookHabit.id)?.spaceId).toBe(books.id);
      expect(core.listProposals({ status: "all" })).toEqual([]);
    });

    it("hides disabled-Space smart views, pins, events, and SSE streams when Agents is enabled with a Space off", async () => {
      const work = core.createSpace({ name: "Website", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "life_area" }).space;
      core.setModuleConfig("agents", { globalMode: "enabled" });

      const workItem = core.createItem({ spaceId: work.id, title: "Visible nav task" });
      const bookItem = core.createItem({ spaceId: books.id, title: "Secret book task" });
      const bookPage = core.createPage({
        spaceId: books.id,
        title: "Secret book page",
        contentMd: "Private",
      });

      core.createStandingOrder({
        name: "Secret book rule",
        commandId: "items.create",
        spaceId: books.id,
        enabled: true,
        maxPerHour: 10,
      });

      const workView = core.createSmartView({
        name: "Website View",
        filter: {
          spaceId: work.id,
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });
      const bookView = core.createSmartView({
        name: "Secret Books View",
        filter: {
          spaceId: books.id,
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      });

      core.togglePin({ entityType: "item", id: workItem.id });
      core.togglePin({ entityType: "item", id: bookItem.id });
      core.togglePin({ entityType: "page", id: bookPage.id });
      core.togglePin({ entityType: "smart_view", id: bookView.id });

      // Turn Agents OFF in Books while keeping global mode = enabled
      core.setModuleConfig("agents", { spaceId: books.id, enabled: false });

      // Missing / unresolvable entity rows fail closed even when global mode is enabled
      const access = core.getAgentAccess();
      expect(access.allowsGlobal).toBe(true);
      expect(canAgentSeeEntity(core, "item", "non-existent-item-id", access)).toBe(false);
      expect(canAgentSeeEntity(core, "standing_order", "non-existent-order", access)).toBe(false);
      expect(canAgentSeeEntity(core, "smart_view", "non-existent-view", access)).toBe(false);
      expect(canAgentSeeEntity(core, "pin", "non-existent-pin", access)).toBe(false);

      // Events and SSE streams are closed to agents (403)
      expect((await request(AGENT_TOKEN, "GET", "/api/events?limit=100")).status).toBe(403);
      expect((await request(AGENT_TOKEN, "GET", "/api/stream?afterSeq=0")).status).toBe(403);

      // Bootstrap and smart-views filter out Books entities and omit recentEvents
      const bootRes = await request(AGENT_TOKEN, "GET", "/api/bootstrap");
      expect(bootRes.status).toBe(200);
      const bootText = await bootRes.text();
      expect(bootText).not.toContain("Secret book");
      expect(bootText).not.toContain("Secret Books View");
      expect(bootText).not.toContain(bookItem.id);
      expect(bootText).not.toContain(bookPage.id);
      expect(bootText).not.toContain(bookView.id);
      const bootJson = JSON.parse(bootText) as {
        pins: Array<{ id: string }>;
        smartViews: Array<{ id: string }>;
        recentEvents: unknown[];
      };
      expect(bootJson.pins.map((p) => p.id)).toEqual([workItem.id]);
      expect(bootJson.smartViews.map((v) => v.id)).toEqual([workView.id]);
      expect(bootJson.recentEvents).toEqual([]);

      const viewsRes = (await (await request(AGENT_TOKEN, "GET", "/api/smart-views")).json()) as {
        smartViews: Array<{ id: string }>;
      };
      expect(viewsRes.smartViews.map((v) => v.id)).toEqual([workView.id]);
    });

    it("blocks board.reorder_items, today.welcome_back_clear, and blockedByIds Space-off bypasses", async () => {
      const work = core.createSpace({ name: "Website", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "life_area" }).space;
      core.setModuleConfig("board", { globalMode: "enabled" });
      core.setModuleConfig("board", { spaceId: work.id, enabled: true });
      core.setModuleConfig("board", { spaceId: books.id, enabled: true });
      core.setModuleConfig("today", { globalMode: "enabled" });

      const workItem = core.createItem({ spaceId: work.id, title: "Ship landing page" });
      const bookItem = core.createItem({
        spaceId: books.id,
        title: "Secret manuscript title",
        scheduledFor: "2026-12-20",
      });

      // Agents globally enabled, with Books switched off
      core.setModuleConfig("agents", { globalMode: "enabled" });
      core.setModuleConfig("agents", { spaceId: books.id, enabled: false });

      // 1. board.reorder_items proposal spoofing enabled spaceId while moving a disabled-Space item
      const reorderProposalRes = await request(AGENT_TOKEN, "POST", "/api/proposals", {
        commandId: "board.reorder_items",
        title: "Reorder across Spaces",
        spaceId: work.id,
        payload: {
          spaceId: work.id,
          moves: [{ id: bookItem.id, position: "a1" }],
        },
      });
      expect(reorderProposalRes.status).toBe(403);
      const reorderBody = (await reorderProposalRes.json()) as { code: string; error: string };
      expect(reorderBody).toMatchObject({
        code: "MODULE_DISABLED",
        error: "Agents are switched off in Books.",
      });
      expect(JSON.stringify(reorderBody)).not.toContain("Secret manuscript title");

      // 2. today.welcome_back_clear is blocked from proposals (human-only)
      const clearProposalRes = await request(AGENT_TOKEN, "POST", "/api/proposals", {
        commandId: "today.welcome_back_clear",
        title: "Drop earlier tasks",
        payload: { action: "drop_all", itemIds: [bookItem.id] },
      });
      expect(clearProposalRes.status).toBe(422);
      expect(await clearProposalRes.json()).toMatchObject({
        code: "VALIDATION",
        error: 'Command "today.welcome_back_clear" is not allowed in proposals',
      });

      // 3. blockedByIds oracle defense on item create/update/proposals and core methods
      for (const [method, path, body] of [
        [
          "POST",
          "/api/commands/items.create",
          { spaceId: work.id, title: "Probe blocker", blockedByIds: [bookItem.id] },
        ],
        ["POST", "/api/commands/items.update", { id: workItem.id, blockedByIds: [bookItem.id] }],
        [
          "POST",
          "/api/proposals",
          {
            commandId: "items.create",
            title: "Propose probe create",
            payload: { spaceId: work.id, title: "Probe", blockedByIds: [bookItem.id] },
          },
        ],
        [
          "POST",
          "/api/proposals",
          {
            commandId: "items.update",
            title: "Propose probe update",
            payload: { id: workItem.id, blockedByIds: [bookItem.id] },
          },
        ],
      ] as const) {
        const res = await request(AGENT_TOKEN, method, path, body);
        expect(res.status, `${method} ${path}`).toBe(403);
        const json = await res.json();
        expect(json, `${method} ${path}`).toMatchObject({
          code: "MODULE_DISABLED",
          error: "Agents are switched off in Books.",
        });
        expect(JSON.stringify(json)).not.toContain("Secret manuscript title");
      }

      // Direct core defense in depth for agent actors
      const agentOpts = { actor: { type: "agent" as const, id: "codex" } };
      expect(() =>
        core.createItem(
          { spaceId: work.id, title: "Direct probe", blockedByIds: [bookItem.id] },
          agentOpts,
        ),
      ).toThrow("Agents are switched off in Books.");
      expect(() =>
        core.updateItem(workItem.id, { blockedByIds: [bookItem.id] }, agentOpts),
      ).toThrow("Agents are switched off in Books.");

      // Nothing was queued or modified
      expect(core.getItem(workItem.id)?.blockedByIds).toEqual([]);
      expect(core.listProposals({ status: "all" })).toEqual([]);
    });

    it("excludes Agents-off, archived, and per_space No-Space items from t3.waitingReplyItemIds and hides githubSyncProblem from agent bootstrap", async () => {
      const work = core.createSpace({ name: "Website", template: "project" }).space;
      const books = core.createSpace({ name: "Books", template: "life_area" }).space;
      const archivedWork = core.createSpace({ name: "Old Site", template: "project" }).space;
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: work.id, enabled: true });
      core.setModuleConfig("agents", { spaceId: books.id, enabled: false });
      core.setModuleConfig("agents", { spaceId: archivedWork.id, enabled: true });

      // Enable T3 and create queued waiting replies across active, Agents-off, archived, and No-Space scopes
      core.setAppStateJson("t3_settings", {
        enabled: true,
        since: core.nowIso(),
        model: { provider: "claudeAgent", model: "claude-opus-5-5", options: [] },
        maxPerHour: 10,
      });
      const workItem = core.createItem({ spaceId: work.id, title: "Allowed T3 task" });
      const bookItem = core.createItem({ spaceId: books.id, title: "Hidden T3 task" });
      const archivedItem = core.createItem({
        spaceId: archivedWork.id,
        title: "Archived T3 task",
      });
      const noSpaceItem = core.createItem({ spaceId: null, title: "No-Space T3 task" });
      core.handoffItemToAgent(
        { itemId: workItem.id, instructions: "Work in T3" },
        { threadId: "t3:chat-work" },
      );
      core.createItemComment(
        { itemId: workItem.id, kind: "answer", body: "Go ahead" },
        { threadId: "t3-waits:chat-work" },
      );
      core.updateItem(bookItem.id, { waitingOn: "agent" });
      core.createItemComment(
        { itemId: bookItem.id, kind: "answer", body: "Secret reply" },
        { threadId: "t3-waits:chat-books" },
      );
      core.updateItem(archivedItem.id, { waitingOn: "agent" });
      core.createItemComment(
        { itemId: archivedItem.id, kind: "answer", body: "Archived reply" },
        { threadId: "t3-waits:chat-archived" },
      );
      core.updateSpace(archivedWork.id, { archivedAt: core.nowIso() });
      core.updateItem(noSpaceItem.id, { waitingOn: "agent" });
      core.createItemComment(
        { itemId: noSpaceItem.id, kind: "answer", body: "No-Space reply" },
        { threadId: "t3-waits:chat-nospace" },
      );

      // Simulate a >24h failing GitHub sync routine
      core.updateRoutine("routine-github-sync", { enabled: true });
      core.conn.db
        .prepare(
          "UPDATE scheduled_routines SET last_status = 'error', last_summary = 'GitHub can''t be reached.' WHERE id = 'routine-github-sync'",
        )
        .run();
      core.setAppStateJson(
        "github_sync_failing_since",
        new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
      );

      // Agents-off, archived, and per_space No-Space replies are excluded from both human and agent bootstrap
      const humanBoot = (await (await request(HUMAN_TOKEN, "GET", "/api/bootstrap")).json()) as {
        t3: { waitingReplyItemIds: string[] };
        githubSyncProblem: { message: string } | null;
      };
      expect(humanBoot.t3.waitingReplyItemIds).toEqual([workItem.id]);
      expect(humanBoot.githubSyncProblem).toMatchObject({ message: "GitHub can't be reached." });

      const agentBoot = (await (await request(AGENT_TOKEN, "GET", "/api/bootstrap")).json()) as {
        t3: { waitingReplyItemIds: string[] };
        githubSyncProblem: unknown;
      };
      expect(agentBoot.t3.waitingReplyItemIds).toEqual([workItem.id]);
      expect(agentBoot.githubSyncProblem).toBeNull();
    });
  });
});
