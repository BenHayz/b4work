import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  runAddCommand,
  runHandoffCommand,
  runPromptCommand,
  runSearchCommand,
  runShowCommand,
  runTodayCommand,
} from "../cli-commands.ts";

const execFileAsync = promisify(execFile);
const cliEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../cli.ts");

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "b4work-wave23-cli-"));
  tempDirs.push(dir);
  return join(dir, "state.sqlite");
}

function makeCaptureIo() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (t: string) => {
        out += t;
      },
      stderr: (t: string) => {
        err += t;
      },
    },
    stdout: () => out,
    stderr: () => err,
  };
}

async function runCliSubprocess(cliArgs: string[]) {
  try {
    const res = await execFileAsync(process.execPath, [cliEntry, ...cliArgs], {
      env: { ...process.env, B4WORK_URL: "", B4WORK_TOKEN: "", B4WORK_DB_PATH: "" },
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 23 (v1.6.0) CLI Power Commands: search, space, handoff & enriched today/show/prompt", () => {
  it("runSearchCommand supports structured flags, inline operators, filter-only queries, flag overrides, conflict checks, and --json", async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const { space: work } = core.createSpace({ name: "Work", template: "project" });
    const { space: home } = core.createSpace({ name: "Home", template: "life_area" });
    const bugLabel = core.createLabel({ spaceId: work.id, name: "bug", color: "#ef4444" });

    const openBug = core.createItem({
      spaceId: work.id,
      title: "Fix OAuth refresh race",
      priority: "high",
      waitingOn: "agent",
      labelIds: [bugLabel.id],
    });
    const doneBug = core.createItem({
      spaceId: work.id,
      title: "Fix legacy OAuth redirect",
      priority: "high",
    });
    core.updateItem(doneBug.id, { completedAt: new Date().toISOString() });
    const personalItem = core.createItem({
      spaceId: null,
      type: "task",
      title: "Renew passport",
      priority: "medium",
      waitingOn: "me",
    });
    const homeItem = core.createItem({
      spaceId: home.id,
      title: "OAuth router admin password",
      priority: "low",
    });
    const workPage = core.createPage({
      spaceId: work.id,
      title: "OAuth Spec",
      contentMd: "Token refresh flow and rotation rules",
    });
    core.close();

    // 1. Reject combining --open and --done
    const conflictBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "OAuth",
        open: true,
        done: true,
        io: conflictBuf.io,
      }),
    ).toBe(1);
    expect(conflictBuf.stderr()).toMatch(/Cannot combine --open and --done/i);

    // 2. Reject missing explicit --db without creating file
    const missingPath = join(dirname(dbPath), "does-not-exist.sqlite");
    const missingBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath: missingPath,
        explicitDbFlag: true,
        spaceFlag: "work",
        open: true,
        io: missingBuf.io,
      }),
    ).toBe(1);
    expect(existsSync(missingPath)).toBe(false);

    // 3. Filter-only search with no free-text query (`--space work --open`)
    const filterOnlyBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        spaceFlag: "work",
        open: true,
        io: filterOnlyBuf.io,
      }),
    ).toBe(0);
    expect(filterOnlyBuf.stdout()).toContain(`[ ] [${openBug.id.slice(0, 6)}]`);
    expect(filterOnlyBuf.stdout()).toContain("[high]");
    expect(filterOnlyBuf.stdout()).toContain("(Work)");
    expect(filterOnlyBuf.stdout()).toContain("[With an agent]");
    expect(filterOnlyBuf.stdout()).not.toContain(doneBug.title);
    expect(filterOnlyBuf.stdout()).not.toContain(homeItem.title);

    // 4. Filter-only `--space personal` + `--waiting me`
    const personalBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        spaceFlag: "personal",
        waitingOn: "me",
        json: true,
        io: personalBuf.io,
      }),
    ).toBe(0);
    const personalJson = JSON.parse(personalBuf.stdout()) as {
      source: string;
      filters: { spaceId: string | null; waitingOn: string };
      results: Array<{ id: string }>;
    };
    expect(personalJson.source).toBe("sqlite");
    expect(personalJson.filters.spaceId).toBeNull();
    expect(personalJson.filters.waitingOn).toBe("me");
    expect(personalJson.results.map((r) => r.id)).toEqual([personalItem.id]);

    // 5. Inline query operators (`in:work is:open p:high waiting:agent #bug OAuth`)
    const inlineBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "in:work is:open p:high waiting:agent #bug OAuth",
        json: true,
        io: inlineBuf.io,
      }),
    ).toBe(0);
    const inlineJson = JSON.parse(inlineBuf.stdout()) as {
      query: string;
      results: Array<{ id: string; completed: boolean }>;
    };
    expect(inlineJson.query).toBe("OAuth");
    expect(inlineJson.results.map((r) => r.id)).toEqual([openBug.id]);
    expect(inlineJson.results[0]?.completed).toBe(false);

    // 6. Explicit CLI flag (`--done`) overrides inline `is:open`
    const overrideBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "in:work is:open OAuth",
        done: true,
        io: overrideBuf.io,
      }),
    ).toBe(0);
    expect(overrideBuf.stdout()).toContain(`[x] [${doneBug.id.slice(0, 6)}]`);
    expect(overrideBuf.stdout()).not.toContain(openBug.title);

    // 7. `--type page` returns only pages
    const pageBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "OAuth",
        entityType: "page",
        json: true,
        io: pageBuf.io,
      }),
    ).toBe(0);
    const pageJson = JSON.parse(pageBuf.stdout()) as {
      results: Array<{ id: string; entityType: string }>;
    };
    expect(pageJson.results.map((r) => r.id)).toEqual([workPage.id]);
    expect(pageJson.results[0]?.entityType).toBe("page");
  });

  it('distinguishes a Space named "Personal" from No Space in search and add commands', async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const { space: personal } = core.createSpace({ name: "Personal", template: "life_area" });
    core.createSpace({ name: "Work", template: "project" });
    const milkInPersonal = core.createItem({ spaceId: personal.id, title: "Buy milk" });
    const looseMilk = core.createItem({ spaceId: null, type: "task", title: "Loose milk note" });
    core.close();

    // 1. `--space personal` targets the Space named Personal, NOT unspaced items
    const personalSpaceBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "milk",
        spaceFlag: "personal",
        io: personalSpaceBuf.io,
      }),
    ).toBe(0);
    expect(personalSpaceBuf.stdout()).toContain("[space:Personal]");
    expect(personalSpaceBuf.stdout()).toContain(milkInPersonal.title);
    expect(personalSpaceBuf.stdout()).not.toContain(looseMilk.title);

    // 2. `--space none` targets unspaced items and prints `[space:No Space]`
    const noneSpaceBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "milk",
        spaceFlag: "none",
        io: noneSpaceBuf.io,
      }),
    ).toBe(0);
    expect(noneSpaceBuf.stdout()).toContain("[space:No Space]");
    expect(noneSpaceBuf.stdout()).toContain(looseMilk.title);
    expect(noneSpaceBuf.stdout()).not.toContain(milkInPersonal.title);

    // 3. Unknown `--space` suggests `(or "none")` instead of repeating `"personal"`
    const missingSpaceBuf = makeCaptureIo();
    expect(
      await runSearchCommand({
        dbPath,
        explicitDbFlag: true,
        query: "milk",
        spaceFlag: "bogus",
        io: missingSpaceBuf.io,
      }),
    ).toBe(1);
    expect(missingSpaceBuf.stderr()).toContain('(or "none")');
    expect(missingSpaceBuf.stderr()).not.toContain('(or "personal")');

    // 4. Usage line uses `--space <name|none>`
    const usageBuf = makeCaptureIo();
    expect(await runSearchCommand({ dbPath, explicitDbFlag: true, io: usageBuf.io })).toBe(1);
    expect(usageBuf.stderr()).toContain("--space <name|none>");

    // 5. `b4work add` says `[No Space · ...]` when unspaced and `[Personal · ...]` when in Personal Space
    const addUnspaced = makeCaptureIo();
    expect(
      await runAddCommand({
        rawText: "Loose item tomorrow",
        dbPath,
        explicitDbFlag: true,
        todayKeyOverride: "2026-12-24",
        io: addUnspaced.io,
      }),
    ).toBe(0);
    expect(addUnspaced.stdout()).toContain("[No Space · 2026-12-25]");

    const addInPersonal = makeCaptureIo();
    expect(
      await runAddCommand({
        rawText: "Buy bread tomorrow",
        spaceFlag: "personal",
        dbPath,
        explicitDbFlag: true,
        todayKeyOverride: "2026-12-24",
        io: addInPersonal.io,
      }),
    ).toBe(0);
    expect(addInPersonal.stdout()).toContain("[Personal · 2026-12-25]");
  });

  it("runHandoffCommand hands off active items with --ref, --in-progress, --prompt, --json, and rejects archived items & agents disabled", async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const { space, statuses } = core.createSpace({
      name: "Engine",
      template: "project",
    });
    core.updateSpace(space.id, {
      settings: { ...space.settings, agentInstructions: "Keep diffs minimal and add tests." },
    });
    const inProgStatus = statuses.find((s) => s.group === "in_progress");
    const cycle = core.createCycle({
      spaceId: space.id,
      name: "Cycle 9",
      startDate: "2026-12-21",
      endDate: "2026-12-28",
      status: "active",
    });
    const parent = core.createItem({ spaceId: space.id, title: "Epic: Engine v2" });
    const item = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      cycleId: cycle.id,
      title: "Implement batching worker",
      description: "Handle backpressure gracefully.",
      meta: {
        links: [
          {
            id: "l-pr",
            url: "https://github.com/acme/engine/pull/77",
            title: "Draft PR #77",
            kind: "pr",
          },
        ],
      },
    });
    const downstream = core.createItem({
      spaceId: space.id,
      title: "Enable batching in CLI",
      blockedByIds: [item.id],
    });
    const specPage = core.createPage({
      spaceId: space.id,
      title: "Batching Design Doc",
      contentMd: "Queue specs",
      linkedItemId: item.id,
    });
    const archivedItem = core.createItem({
      spaceId: space.id,
      title: "Archived Old Task",
    });
    core.updateItem(archivedItem.id, { archivedAt: new Date().toISOString() });
    core.close();

    // 1. Reject archived items (never resolves archived/deleted)
    const archBuf = makeCaptureIo();
    expect(
      await runHandoffCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: archivedItem.id.slice(0, 8),
        instructions: "Try handoff",
        io: archBuf.io,
      }),
    ).toBe(1);
    expect(archBuf.stderr()).toMatch(/No active item starts with/i);

    // 2. Handoff with --ref, --in-progress, --prompt -> pure enriched Markdown on stdout!
    const promptBuf = makeCaptureIo();
    expect(
      await runHandoffCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: item.id.slice(0, 8),
        instructions: "Implement backpressure tests and verify edge cases",
        agentRef: "codex/worker-7",
        moveToInProgress: true,
        prompt: true,
        io: promptBuf.io,
      }),
    ).toBe(0);
    const md = promptBuf.stdout();
    expect(md).toContain("# Implement batching worker");
    expect(md).toContain("**Part of:** Epic: Engine v2");
    expect(md).toContain("**Cycle:** Cycle 9 (2026-12-21 to 2026-12-28)");
    expect(md).toContain("**Agent:** codex/worker-7");
    expect(md).toContain("## Instructions for Engine");
    expect(md).toContain("Keep diffs minimal and add tests.");
    expect(md).toContain("## Blocking");
    expect(md).toContain(downstream.title);
    expect(md).toContain("## Pages");
    expect(md).toContain(specPage.title);
    expect(md).toContain("## Links");
    expect(md).toContain("- [Draft PR #77](https://github.com/acme/engine/pull/77)");
    expect(md).toContain("Implement backpressure tests and verify edge cases");
    expect(promptBuf.stderr()).toContain("Handed off");

    // Verify DB state updated atomically
    const verifyCore = new B4WorkCore(dbPath);
    const updated = verifyCore.getItem(item.id);
    expect(updated?.waitingOn).toBe("agent");
    expect(updated?.agentRef).toBe("codex/worker-7");
    expect(updated?.statusId).toBe(inProgStatus?.id);
    verifyCore.close();

    // 3. Handoff with --json on downstream item
    const jsonBuf = makeCaptureIo();
    expect(
      await runHandoffCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: downstream.id.slice(0, 8),
        instructions: "Wire CLI flag after worker merges",
        agentRef: "claude/t-2",
        json: true,
        io: jsonBuf.io,
      }),
    ).toBe(0);
    const handoffJson = JSON.parse(jsonBuf.stdout()) as {
      source: string;
      item: { id: string; waitingOn: string; agentRef: string };
      comment: { kind: string; body: string };
      batchId: string;
    };
    expect(handoffJson.source).toBe("sqlite");
    expect(handoffJson.item.id).toBe(downstream.id);
    expect(handoffJson.item.waitingOn).toBe("agent");
    expect(handoffJson.item.agentRef).toBe("claude/t-2");
    expect(handoffJson.comment.kind).toBe("handoff");
    expect(handoffJson.batchId).toBeTruthy();

    // 4. Reject when Agents module is disabled
    const disableCore = new B4WorkCore(dbPath);
    disableCore.setModuleConfig("agents", { globalMode: "disabled" });
    disableCore.close();

    const disBuf = makeCaptureIo();
    expect(
      await runHandoffCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: item.id.slice(0, 8),
        instructions: "Should fail when agents disabled",
        io: disBuf.io,
      }),
    ).toBe(1);
    expect(disBuf.stderr()).toContain("Agents is off.");
  });

  it("enriches runTodayCommand (due soon, with agents), runShowCommand, and runPromptCommand (parent, cycle, blocking, linkedPages, links)", async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const targetDate = "2026-12-22";
    const { space } = core.createSpace({ name: "Product", template: "project" });
    const cycle = core.createCycle({
      spaceId: space.id,
      name: "v1.6 Launch",
      startDate: "2026-12-20",
      endDate: "2026-12-27",
      status: "active",
    });
    const overdueItem = core.createItem({
      spaceId: space.id,
      title: "Renew SSL cert",
      priority: "urgent",
      dueAt: "2026-12-20T23:59:59.000Z",
    });
    const dueSoonItem = core.createItem({
      spaceId: space.id,
      title: "Send release blog draft",
      dueAt: "2026-12-24T23:59:59.000Z",
    });
    const parentItem = core.createItem({
      spaceId: space.id,
      title: "Release Readiness",
    });
    const agentItem = core.createItem({
      spaceId: space.id,
      parentId: parentItem.id,
      cycleId: cycle.id,
      title: "Audit CLI commands",
      waitingOn: "agent",
      waitingNote: "Running full CLI verification",
      agentRef: "neon/worker-2",
      meta: {
        links: [
          {
            id: "doc-1",
            url: "https://docs.google.com/document/d/abc",
            title: "Launch Spec",
            kind: "doc",
          },
        ],
      },
    });
    const blockedItem = core.createItem({
      spaceId: space.id,
      title: "Publish npm tarball",
      blockedByIds: [agentItem.id],
    });
    const linkedPage = core.createPage({
      spaceId: space.id,
      title: "CLI Verification Notes",
      contentMd: "Checklist for v1.6.0",
      linkedItemId: agentItem.id,
    });
    core.close();

    // 1. Enriched `today` shows what is due soon and what agents have
    const todayBuf = makeCaptureIo();
    expect(
      await runTodayCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: targetDate,
        io: todayBuf.io,
      }),
    ).toBe(0);
    const todayOut = todayBuf.stdout();
    expect(todayOut).toContain("Due soon (2)");
    expect(todayOut).toContain(
      `[${overdueItem.id.slice(0, 6)}] [urgent] Renew SSL cert (Product) [overdue: 2026-12-20]`,
    );
    expect(todayOut).toContain(
      `[${dueSoonItem.id.slice(0, 6)}] Send release blog draft (Product) [due: 2026-12-24]`,
    );
    expect(todayOut).toContain("With agents (1)");
    expect(todayOut).toContain(
      `[${agentItem.id.slice(0, 6)}] Audit CLI commands · Release Readiness (Product) · neon/worker-2`,
    );
    expect(todayOut).toContain("Running full CLI verification");

    // 2. Enriched `show` (human + JSON) renders parent, cycle, blocking, linkedPages, and Reference Links
    const showBuf = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: agentItem.id.slice(0, 8),
        io: showBuf.io,
      }),
    ).toBe(0);
    const showOut = showBuf.stdout();
    expect(showOut).toContain(`Parent:    [${parentItem.id.slice(0, 6)}] Release Readiness`);
    expect(showOut).toContain("Cycle:     v1.6 Launch (2026-12-20 → 2026-12-27)");
    expect(showOut).toContain("Blocking (1):");
    expect(showOut).toContain(`[${blockedItem.id.slice(0, 6)}] Publish npm tarball`);
    expect(showOut).toContain("Pages (1):");
    expect(showOut).toContain(`[${linkedPage.id.slice(0, 6)}] [doc] CLI Verification Notes`);
    expect(showOut).toContain("Links (1):");
    expect(showOut).toContain("[DOC] Launch Spec — https://docs.google.com/document/d/abc");

    const showJsonBuf = makeCaptureIo();
    expect(
      await runShowCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: agentItem.id.slice(0, 8),
        json: true,
        io: showJsonBuf.io,
      }),
    ).toBe(0);
    const showJson = JSON.parse(showJsonBuf.stdout()) as {
      parent: { id: string };
      cycle: { id: string; name: string };
      blocking: Array<{ id: string }>;
      linkedPages: Array<{ id: string; title: string }>;
      links: Array<{ url: string; kind: string }>;
    };
    expect(showJson.parent.id).toBe(parentItem.id);
    expect(showJson.cycle.id).toBe(cycle.id);
    expect(showJson.blocking.map((b) => b.id)).toEqual([blockedItem.id]);
    expect(showJson.linkedPages.map((p) => p.id)).toEqual([linkedPage.id]);
    expect(showJson.links[0]?.url).toBe("https://docs.google.com/document/d/abc");

    // 3. Enriched `prompt` renders parent, cycle, blocking, linkedPages, and Reference Links
    const promptBuf = makeCaptureIo();
    expect(
      await runPromptCommand({
        dbPath,
        explicitDbFlag: true,
        idOrPrefix: agentItem.id.slice(0, 8),
        raw: true,
        io: promptBuf.io,
      }),
    ).toBe(0);
    const promptOut = promptBuf.stdout();
    expect(promptOut).toContain(
      `- **Part of:** Release Readiness (\`${parentItem.id.slice(0, 8)}\`)`,
    );
    expect(promptOut).toContain("- **Cycle:** v1.6 Launch (2026-12-20 to 2026-12-27)");
    expect(promptOut).toContain("## Blocking");
    expect(promptOut).toContain("Publish npm tarball");
    expect(promptOut).toContain("## Pages");
    expect(promptOut).toContain("CLI Verification Notes");
    expect(promptOut).toContain("## Links");
    expect(promptOut).toContain("- [Launch Spec](https://docs.google.com/document/d/abc)");
  });

  it("wires live HTTP daemon routes cleanly for search, handoff, show & prompt (ephemeral port 0)", async () => {
    const core = new B4WorkCore(":memory:");
    const { space } = core.createSpace({ name: "Cloud", template: "project" });
    const parent = core.createItem({ spaceId: space.id, title: "Cloud Migration" });
    const item = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Migrate queues",
      priority: "high",
    });
    const linked = core.createPage({
      spaceId: space.id,
      title: "Queue Spec",
      contentMd: "Details",
      linkedItemId: item.id,
    });

    const TOKEN = "wave23-http-cli-token-123456";
    const recordedUrls: string[] = [];
    const mockApp = new Hono();
    mockApp.get("/api/health", (c) =>
      c.json({
        ok: true,
        service: "b4work-daemon",
        version: "1.6.0",
        enabledModules: ["today", "intake", "pages", "cycles", "agents"],
        nonDisabledModules: ["today", "intake", "pages", "cycles", "agents"],
      }),
    );
    mockApp.get("/api/spaces", (c) => c.json({ spaces: core.listSpacesWithMeta() }));
    mockApp.get("/api/labels", (c) => c.json({ labels: core.listLabels() }));
    mockApp.get("/api/modules", (c) => c.json({ modules: core.listEffectiveModules() }));
    mockApp.get("/api/search", (c) => {
      recordedUrls.push(c.req.url);
      const q = c.req.query("q") ?? "";
      const rawSpace = c.req.query("spaceId");
      const spaceId = rawSpace === undefined ? undefined : rawSpace === "null" ? null : rawSpace;
      const results = core.search(q, {
        limit: Number(c.req.query("limit") ?? 20),
        spaceId,
        entityType: (c.req.query("entityType") as "item" | "page" | undefined) ?? undefined,
        status: (c.req.query("status") as "open" | "done" | undefined) ?? undefined,
        priority: (c.req.query("priority") as "high" | undefined) ?? undefined,
      });
      return c.json({ query: q, results });
    });
    mockApp.get("/api/items", (c) => {
      const idPrefix = c.req.query("idPrefix");
      const includeArchived = c.req.query("includeArchived") === "true";
      const items = core.listItems({
        idPrefix,
        includeCompleted: true,
        includeArchived,
        limit: 10,
      });
      return c.json({ items, total: items.length });
    });
    mockApp.get("/api/items/:id", (c) => {
      const found = core.getItem(c.req.param("id"));
      if (!found) return c.json({ error: "Not found" }, 404);
      return c.json({
        item: found,
        subtasks: core.listSubtasks(found.id),
        parent: found.parentId ? core.getItem(found.parentId) : null,
        blockedBy: core.listBlockedByItems(found),
        blocking: core.listBlockingItems(found.id),
        linkedPages: core.listLinkedPagesForItem(found.id),
        comments: core.listItemComments(found.id),
      });
    });
    mockApp.post("/api/items/:id/handoff", async (c) => {
      recordedUrls.push(c.req.url);
      const body = (await c.req.json()) as {
        instructions: string;
        agentRef?: string | null;
        moveToInProgress?: boolean;
        expectedVersion?: number;
      };
      const res = core.handoffItemToAgent({ itemId: c.req.param("id"), ...body });
      return c.json(res);
    });

    const server = serve({ fetch: mockApp.fetch, hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => {
      if (server.listening) r();
      else server.once("listening", r);
    });
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const dummyDb = join(tmpdir(), "unused-wave23-http.sqlite");

    try {
      const searchBuf = makeCaptureIo();
      expect(
        await runSearchCommand({
          dbPath: dummyDb,
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          spaceFlag: "cloud",
          open: true,
          priority: "high",
          json: true,
          io: searchBuf.io,
        }),
      ).toBe(0);
      expect(JSON.parse(searchBuf.stdout()).results.map((r: { id: string }) => r.id)).toEqual([
        item.id,
      ]);

      const handoffBuf = makeCaptureIo();
      expect(
        await runHandoffCommand({
          dbPath: dummyDb,
          explicitHttpTarget: true,
          envUrl: baseUrl,
          envToken: TOKEN,
          idOrPrefix: item.id.slice(0, 8),
          instructions: "Run queue benchmarks",
          agentRef: "claude/http-1",
          moveToInProgress: true,
          prompt: true,
          io: handoffBuf.io,
        }),
      ).toBe(0);
      expect(handoffBuf.stdout()).toContain("## Pages");
      expect(handoffBuf.stdout()).toContain(linked.title);
      expect(handoffBuf.stdout()).toContain("**Part of:** Cloud Migration");
      expect(handoffBuf.stderr()).toContain("Handed off");
      expect(handoffBuf.stderr()).not.toContain("live daemon");

      expect(recordedUrls.some((u) => u.includes("/api/search?"))).toBe(true);
      expect(recordedUrls.some((u) => u.includes(`/api/items/${item.id}/handoff`))).toBe(true);
    } finally {
      server.close();
      core.close();
    }
  });

  it("verifies cli.ts flag parsing, strict validation, and printHelp() documentation via subprocess", async () => {
    const dbPath = makeTempDb();
    const core = new B4WorkCore(dbPath);
    const { space } = core.createSpace({ name: "Studio", template: "project" });
    const item = core.createItem({
      spaceId: space.id,
      title: "Polish onboarding flow",
      priority: "high",
    });
    core.close();

    // 1. Help lists the commands, and explains one of them
    const helpRes = await runCliSubprocess(["help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toMatch(/^ {2}handoff +Give an item to an agent$/m);
    for (const args of [
      ["help", "search"],
      ["search", "--help"],
    ]) {
      const searchHelp = await runCliSubprocess(args);
      expect(searchHelp.code).toBe(0);
      expect(searchHelp.stdout).toContain('b4work search ["<text>"]');
      expect(searchHelp.stdout).toContain("--waiting <who>");
    }

    // 2. Reject --open + --done conflict in cli.ts
    const conflictRes = await runCliSubprocess([
      "search",
      "onboarding",
      "--open",
      "--done",
      "--db",
      dbPath,
    ]);
    expect(conflictRes.code).not.toBe(0);
    expect(conflictRes.stderr).toMatch(/Cannot combine --open and --done/i);

    // 3. Filter-only search via CLI subprocess
    const searchRes = await runCliSubprocess([
      "search",
      "--space",
      "studio",
      "--open",
      "--priority",
      "high",
      "--json",
      "--db",
      dbPath,
    ]);
    expect(searchRes.code).toBe(0);
    expect(JSON.parse(searchRes.stdout).results.map((r: { id: string }) => r.id)).toEqual([
      item.id,
    ]);

    // 4. `b4work space studio` via CLI subprocess
    const spaceRes = await runCliSubprocess(["space", "studio", "--db", dbPath]);
    expect(spaceRes.code).toBe(0);
    expect(spaceRes.stdout).toMatch(/^Studio, /);
    expect(spaceRes.stdout).toContain("Polish onboarding flow");

    // 5. `b4work handoff` with --prompt via CLI subprocess
    const handoffRes = await runCliSubprocess([
      "handoff",
      item.id.slice(0, 8),
      "Tighten spacing on step 2",
      "--ref",
      "neon/sub-1",
      "--in-progress",
      "--prompt",
      "--db",
      dbPath,
    ]);
    expect(handoffRes.code).toBe(0);
    expect(handoffRes.stdout).toContain("# Polish onboarding flow");
    expect(handoffRes.stdout).toContain("**Agent:** neon/sub-1");
    expect(handoffRes.stdout).toContain("Tighten spacing on step 2");
  });

  it("runTodayCommand reports true X of Y totals and surfaces urgent/upcoming due items ahead of overdue backlogs (#178)", async () => {
    const dbPath = makeTempDb();
    const targetDate = "2026-12-22";
    const core = new B4WorkCore(dbPath, { clock: () => new Date(`${targetDate}T12:00:00Z`) });
    core.completeOnboarding({ presetId: "builder_pm" });
    const { space } = core.createSpace({ name: "Operations", template: "project" });
    for (let i = 0; i < 63; i += 1) {
      core.createItem({ spaceId: space.id, title: `Waiting ${i}`, waitingOn: "me" });
    }
    for (let i = 0; i < 45; i += 1) {
      core.createItem({
        spaceId: space.id,
        title: `Overdue ${i}`,
        dueAt: "2026-11-01T23:59:59.000Z",
      });
    }
    core.createItem({
      spaceId: space.id,
      title: "Urgent bill for tomorrow",
      priority: "urgent",
      dueAt: "2026-12-23T23:59:59.000Z",
    });
    for (let i = 0; i < 230; i += 1) {
      core.createItem({ spaceId: space.id, title: `Earlier ${i}`, scheduledFor: "2026-12-10" });
    }
    for (let i = 0; i < 220; i += 1) {
      core.createItem({ spaceId: space.id, title: `Today ${i}`, scheduledFor: targetDate });
    }
    core.close();

    const buf = makeCaptureIo();
    expect(
      await runTodayCommand({
        dbPath,
        explicitDbFlag: true,
        dateKey: targetDate,
        io: buf.io,
      }),
    ).toBe(0);
    const out = buf.stdout();
    expect(out).toContain("Needs me (50 of 63)");
    expect(out).toContain("… and 13 more");
    expect(out).toContain("Due soon (30 of 46)");
    expect(out).toContain("Urgent bill for tomorrow");
    expect(out).toContain("… and 16 more");
    expect(out).toContain("Left from earlier (200 of 230)");
    expect(out).toContain("… and 30 more");
    expect(out).toContain("Plan for today (200 of 220)");
    expect(out).toContain("… and 20 more");
  });
});
