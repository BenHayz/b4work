import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { assertSafeBind } from "../security.ts";

const TEST_TOKEN = "test-secret-token-0123456789abcdef";

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    authorization: `Bearer ${TEST_TOKEN}`,
    host: "127.0.0.1:4310",
    "content-type": "application/json",
    ...extra,
  };
}

describe("B4Work daemon HTTP API & security", () => {
  let core: B4WorkCore;
  let shutdown: AbortController;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    shutdown = new AbortController();
    app = createApp(core, {
      authToken: TEST_TOKEN,
      shutdownSignal: shutdown.signal,
    });
  });

  afterEach(() => {
    shutdown.abort();
    core.close();
  });

  it("blocks unauthenticated, cross-origin, foreign Host, and text/plain CSRF requests", async () => {
    // Missing token -> 401
    const noAuth = await app.request("/api/bootstrap", {
      headers: { host: "127.0.0.1:4310" },
    });
    expect(noAuth.status).toBe(401);

    // Wrong token -> 401
    const badAuth = await app.request("/api/bootstrap", {
      headers: { host: "127.0.0.1:4310", authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);

    // DNS rebinding: foreign Host header -> 403
    const foreignHost = await app.request("/api/bootstrap", {
      headers: authHeaders({ host: "evil.example.com" }),
    });
    expect(foreignHost.status).toBe(403);

    // Cross-origin GET and DELETE preflight -> 403, never wildcard CORS
    const foreignOrigin = await app.request("/api/bootstrap", {
      headers: authHeaders({ origin: "https://evil.example.com" }),
    });
    expect(foreignOrigin.status).toBe(403);
    expect(foreignOrigin.headers.get("access-control-allow-origin")).toBeNull();

    const preflight = await app.request("/api/items/123", {
      method: "OPTIONS",
      headers: {
        host: "127.0.0.1:4310",
        origin: "https://evil.example.com",
        "access-control-request-method": "DELETE",
      },
    });
    expect(preflight.status).toBe(403);

    // Simple-request text/plain CSRF POST -> 415
    const textPlainPost = await app.request("/api/items", {
      method: "POST",
      headers: authHeaders({ "content-type": "text/plain" }),
      body: JSON.stringify({ title: "CSRF attempt" }),
    });
    expect(textPlainPost.status).toBe(415);

    // Bodyless POST without application/json -> 415
    const noCtPreset = await app.request("/api/presets/minimal_daily", {
      method: "POST",
      headers: { host: "127.0.0.1:4310", authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(noCtPreset.status).toBe(415);

    // Refuses non-loopback bind without explicit token
    expect(() => assertSafeBind("0.0.0.0", undefined)).toThrow();
    expect(() => assertSafeBind("0.0.0.0", TEST_TOKEN)).not.toThrow();
  });

  it("does not leak dbPath, enforces server-side module gating, and validates query bounds", async () => {
    const healthRes = await app.request("/api/health", { headers: authHeaders() });
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health.ok).toBe(true);
    expect(health.dbPath).toBeUndefined();

    const bootRes = await app.request("/api/bootstrap", { headers: authHeaders() });
    const boot = (await bootRes.json()) as Record<string, unknown>;
    expect(boot.dbPath).toBeUndefined();
    expect(boot.isFirstRun).toBe(true);

    // The simple setup has no pages -> POST /api/pages returns 403 MODULE_DISABLED
    const presetRes = await app.request("/api/presets/custom", {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(presetRes.status).toBe(200);

    const blockedPage = await app.request("/api/pages", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ title: "Should fail" }),
    });
    expect(blockedPage.status).toBe(403);
    const blockedBody = (await blockedPage.json()) as { code: string };
    expect(blockedBody.code).toBe("MODULE_DISABLED");

    // Invalid query params & negative limits return 400
    const badLimit = await app.request("/api/events?limit=-1", { headers: authHeaders() });
    expect(badLimit.status).toBe(400);

    const badType = await app.request("/api/items?type=bogus", { headers: authHeaders() });
    expect(badType.status).toBe(400);
  });

  it("supports full CRUD, Command dispatch, Undo, and SSE Last-Event-ID replay with clean shutdown", async () => {
    const spaceRes = await app.request("/api/spaces", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "Core Engine", template: "project" }),
    });
    expect(spaceRes.status).toBe(201);
    const createdSpace = (await spaceRes.json()) as { space: { id: string } };

    // Create item via unified Command endpoint with agent attribution
    const cmdRes = await app.request("/api/commands/items.create", {
      method: "POST",
      headers: authHeaders({
        "x-b4work-actor-type": "agent",
        "x-b4work-actor-id": "claude-code",
      }),
      body: JSON.stringify({ spaceId: createdSpace.space.id, title: "Wire MCP" }),
    });
    expect(cmdRes.status).toBe(200);
    const cmdBody = (await cmdRes.json()) as { result: { id: string } };

    const getOne = await app.request(`/api/items/${cmdBody.result.id}`, {
      headers: authHeaders(),
    });
    expect(getOne.status).toBe(200);

    // SSE with Last-Event-ID=0 replays slim events and terminates cleanly when shutdown aborts
    const sseRes = await app.request("/api/stream", {
      headers: {
        host: "127.0.0.1:4310",
        authorization: `Bearer ${TEST_TOKEN}`,
        "last-event-id": "0",
      },
    });
    expect(sseRes.status).toBe(200);
    // Abort shutdown shortly after connecting so stream resolves cleanly
    setTimeout(() => shutdown.abort(), 30);
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: connected");
    expect(sseText).toContain("event: change");
    expect(sseText).toContain("item.created");
  });

  it("serves Phase 1 onboarding, status CRUD, custom field definitions, and Kanban batch reorder", async () => {
    const onboardRes = await app.request("/api/onboarding/complete", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ presetId: "builder_pm", seedStarterSpaces: true }),
    });
    expect(onboardRes.status).toBe(200);
    const { bootstrap } = (await onboardRes.json()) as {
      bootstrap: {
        isFirstRun: boolean;
        spaces: Array<{ space: { id: string; name: string }; statuses: Array<{ id: string }> }>;
      };
    };
    expect(bootstrap.isFirstRun).toBe(false);
    const work = bootstrap.spaces.find((s) => s.space.name === "Work");
    if (!work) throw new Error("Expected starter Work space");

    // Add custom status
    const statusRes = await app.request(`/api/spaces/${work.space.id}/statuses`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "In Review", group: "in_progress" }),
    });
    expect(statusRes.status).toBe(201);
    const { status } = (await statusRes.json()) as { status: { id: string } };

    // Add custom field definition
    const fieldRes = await app.request(`/api/spaces/${work.space.id}/fields`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ label: "Effort", type: "rating" }),
    });
    expect(fieldRes.status).toBe(201);

    // Create item & batch reorder into the new status column
    const itemRes = await app.request("/api/items", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spaceId: work.space.id, title: "Drag me" }),
    });
    const { item } = (await itemRes.json()) as { item: { id: string } };

    const reorderRes = await app.request("/api/items/reorder", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        spaceId: work.space.id,
        moves: [{ id: item.id, statusId: status.id, position: "aW" }],
      }),
    });
    expect(reorderRes.status).toBe(200);
    const { items: reordered } = (await reorderRes.json()) as {
      items: Array<{ id: string; statusId: string; position: string }>;
    };
    expect(reordered[0]?.statusId).toBe(status.id);
    expect(reordered[0]?.position).toBe("aW");

    // Keys longer than 64 characters are accepted (not rejected with 400 Validation error)
    const longKey = `a${"z".repeat(80)}V`;
    const longReorderRes = await app.request("/api/items/reorder", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        spaceId: work.space.id,
        moves: [{ id: item.id, statusId: status.id, position: longKey }],
      }),
    });
    expect(longReorderRes.status).toBe(200);
    const { items: longReordered } = (await longReorderRes.json()) as {
      items: Array<{ id: string; statusId: string; position: string }>;
    };
    expect(longReordered[0]?.position).toBe(longKey);
  });

  it("serves Phase 2 Today rollover, habits, and Daily Log revisions over HTTP", async () => {
    const today = "2026-12-20";
    // Create an earlier scheduled item and verify it surfaces in /api/today rollover
    const oldRes = await app.request("/api/items", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ title: "Yesterday task", scheduledFor: "2026-12-19" }),
    });
    const { item: oldItem } = (await oldRes.json()) as { item: { id: string } };

    const todayRes = await app.request(`/api/today?date=${today}`, { headers: authHeaders() });
    expect(todayRes.status).toBe(200);
    const { summary } = (await todayRes.json()) as {
      summary: { rolloverItems: Array<{ id: string }>; scheduledItems: Array<{ id: string }> };
    };
    expect(summary.rolloverItems.map((i) => i.id)).toContain(oldItem.id);

    const rollRes = await app.request("/api/today/rollover", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ id: oldItem.id, action: "today", dateKey: today }),
    });
    expect(rollRes.status).toBe(200);

    // A habit, and how it is going
    const habitRes = await app.request("/api/habits", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ title: "Stretch", targetPerWeek: 7 }),
    });
    expect(habitRes.status).toBe(201);
    const { habit } = (await habitRes.json()) as { habit: { id: string } };

    const logRes = await app.request(`/api/habits/${habit.id}/log`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ dateKey: today, completed: true }),
    });
    expect(logRes.status).toBe(200);

    const listHabitsRes = await app.request(`/api/habits?date=${today}`, {
      headers: authHeaders(),
    });
    const { habits } = (await listHabitsRes.json()) as {
      habits: unknown[];
    };
    expect(habits).toMatchObject([{ completedToday: true, completedThisWeek: 1 }]);
    const historyRes = await app.request(`/api/habits/${habit.id}/history?days=7&date=${today}`, {
      headers: authHeaders(),
    });
    const { days } = (await historyRes.json()) as { days: unknown[] };
    expect(days).toHaveLength(7);
    expect(days.at(-1)).toEqual({ dateKey: today, completed: true });

    // Upsert Daily Log twice and read revisions
    const d1 = await app.request("/api/pages/daily", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ dateKey: today, contentMd: "Check-in 1" }),
    });
    expect(d1.status).toBe(200);
    const { page } = (await d1.json()) as { page: { id: string } };

    await app.request("/api/pages/daily", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ dateKey: today, contentMd: "Check-in 2" }),
    });

    const revRes = await app.request(`/api/pages/${page.id}/revisions`, {
      headers: authHeaders(),
    });
    expect(revRes.status).toBe(200);
    const { revisions } = (await revRes.json()) as { revisions: Array<{ version: number }> };
    expect(revisions.map((r) => r.version)).toEqual([2, 1]);
  });

  it("blocks Host-spoofed static GET / from leaking auth cookie, gates remote auto-cookie, and serves batches & exports", async () => {
    const webDir = mkdtempSync(join(tmpdir(), "b4work-webdist-"));
    writeFileSync(join(webDir, "index.html"), "<!doctype html><html><body>B4Work</body></html>");

    try {
      // 1. Loopback standalone app blocks spoofed Host on GET / (no cookie leaked!)
      const staticApp = createApp(core, {
        authToken: TEST_TOKEN,
        webDistDir: webDir,
        allowAutoCookie: true,
      });
      const spoofed = await staticApp.request("/", {
        headers: { host: "evil.example.com" },
      });
      expect(spoofed.status).toBe(403);
      expect(spoofed.headers.get("set-cookie")).toBeNull();

      // Valid loopback GET / issues HttpOnly cookie
      const localOk = await staticApp.request("/", {
        headers: { host: "127.0.0.1:4310" },
      });
      expect(localOk.status).toBe(200);
      expect(localOk.headers.get("set-cookie")).toContain("b4work_token=");

      // 2. Non-loopback bind (allowAutoCookie: false) NEVER auto-sets cookie on GET /
      const remoteApp = createApp(core, {
        authToken: TEST_TOKEN,
        webDistDir: webDir,
        allowAutoCookie: false,
        allowedHosts: ["b4work.local"],
      });
      const remoteGet = await remoteApp.request("/", {
        headers: { host: "b4work.local" },
      });
      expect(remoteGet.status).toBe(200);
      expect(remoteGet.headers.get("set-cookie")).toBeNull();

      // Explicit POST /api/auth/session with valid token issues cookie
      const badLogin = await remoteApp.request("/api/auth/session", {
        method: "POST",
        headers: { host: "b4work.local", "content-type": "application/json" },
        body: JSON.stringify({ token: "wrong" }),
      });
      expect(badLogin.status).toBe(401);

      const goodLogin = await remoteApp.request("/api/auth/session", {
        method: "POST",
        headers: { host: "b4work.local", "content-type": "application/json" },
        body: JSON.stringify({ token: TEST_TOKEN }),
      });
      expect(goodLogin.status).toBe(200);
      expect(goodLogin.headers.get("set-cookie")).toContain("b4work_token=");

      // 3. Agent batch headers + /api/batches + /api/batches/:id/undo + /api/export
      const batchId = "http-batch-1";
      await app.request("/api/commands/agents.ask_human", {
        method: "POST",
        headers: authHeaders({
          "x-b4work-actor-type": "agent",
          "x-b4work-actor-id": "codex",
          "x-b4work-batch-id": batchId,
        }),
        body: JSON.stringify({
          title: "Confirm deployment window",
          question: "Ship tonight or tomorrow morning?",
        }),
      });

      const batchesRes = await app.request("/api/batches?actorType=agent", {
        headers: authHeaders(),
      });
      expect(batchesRes.status).toBe(200);
      const { batches } = (await batchesRes.json()) as {
        batches: Array<{ batchId: string; undoableCount: number }>;
      };
      expect(batches[0]?.batchId).toBe(batchId);
      expect(batches[0]?.undoableCount).toBe(2);

      const exportMd = await app.request("/api/export?format=markdown", {
        headers: authHeaders(),
      });
      expect(exportMd.status).toBe(200);
      expect(await exportMd.text()).toContain("Confirm deployment window");

      const undoBatchRes = await app.request(`/api/batches/${batchId}/undo`, {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(undoBatchRes.status).toBe(200);

      const listRes = await app.request("/api/items?waitingOn=me", { headers: authHeaders() });
      const listJson = (await listRes.json()) as {
        items: unknown[];
        total: number;
        hasMore: boolean;
      };
      expect(listJson.items).toHaveLength(0);
      expect(listJson.total).toBe(0);
      expect(listJson.hasMore).toBe(false);

      // 4. Phase 4 Evening Draft & Welcome-Back batch clear over HTTP
      await app.request("/api/items", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ title: "Stale 1", scheduledFor: "2026-12-10" }),
      });
      await app.request("/api/items", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ title: "Stale 2", scheduledFor: "2026-12-11" }),
      });

      const draftRes = await app.request("/api/today/evening-draft?date=2026-12-21", {
        headers: authHeaders(),
      });
      expect(draftRes.status).toBe(200);
      const { draft } = (await draftRes.json()) as { draft: { draftMd: string } };
      expect(draft.draftMd).toContain("## Recap");

      const wbRes = await app.request("/api/today/welcome-back", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ action: "drop_all", dateKey: "2026-12-21" }),
      });
      expect(wbRes.status).toBe(200);
      const wbBody = (await wbRes.json()) as { batchId: string; count: number };
      expect(wbBody.count).toBe(2);
      expect(wbBody.batchId).toBeTruthy();

      // 5. Wave 3 Proposals API + ICS/GitHub Connector API
      const badPropRes = await app.request("/api/proposals", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          commandId: "unknown.cmd",
          title: "Should fail",
          payload: {},
        }),
      });
      expect(badPropRes.status).toBe(422);

      const propRes = await app.request("/api/proposals", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          commandId: "items.create",
          title: "Propose adding release checklist",
          payload: { title: "Release checklist", scheduledFor: "2026-12-22" },
          tainted: true,
        }),
      });
      expect(propRes.status).toBe(201);
      const { proposal } = (await propRes.json()) as { proposal: { id: string } };

      const approveRes = await app.request(`/api/proposals/${proposal.id}/approve`, {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(approveRes.status).toBe(200);
      const approvedBody = (await approveRes.json()) as {
        proposal: { status: string };
        batchId: string;
      };
      expect(approvedBody.proposal.status).toBe("executed");

      const icsRes = await app.request("/api/connectors/ics/sync", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          icsText: [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:http-ics-1",
            "DTSTART:20261222",
            "SUMMARY:Dentist Appointment",
            "END:VEVENT",
            "END:VCALENDAR",
          ].join("\r\n"),
          fromDateKey: "2026-12-20",
          toDateKey: "2026-12-30",
        }),
      });
      expect(icsRes.status).toBe(200);
      const icsJson = (await icsRes.json()) as { result: { created: number } };
      expect(icsJson.result.created).toBe(1);

      // 6. Wave 4 Metrics API + Vault Mirror HTTP API
      const metricsRes = await app.request("/api/metrics?days=14&date=2026-12-21", {
        headers: authHeaders(),
      });
      expect(metricsRes.status).toBe(200);
      const { metrics } = (await metricsRes.json()) as { metrics: { days: unknown[] } };
      expect(metrics.days).toHaveLength(14);

      const mirrorDir = join(webDir, "vault-mirror");
      const mirrorExportRes = await app.request("/api/mirror/export", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ dir: mirrorDir }),
      });
      expect(mirrorExportRes.status).toBe(200);
      const mirrorImportRes = await app.request("/api/mirror/import", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ dir: mirrorDir }),
      });
      expect(mirrorImportRes.status).toBe(200);

      // 7. Wave 5 Scheduled Routines HTTP API
      const routinesRes = await app.request("/api/routines", { headers: authHeaders() });
      expect(routinesRes.status).toBe(200);
      const { routines } = (await routinesRes.json()) as {
        routines: Array<{ id: string; kind: string }>;
      };
      const weekly = routines.find((r) => r.kind === "weekly_review_page");
      expect(weekly).toBeTruthy();

      const runRes = await app.request(`/api/routines/${weekly?.id}/run`, {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(runRes.status).toBe(200);
      const runJson = (await runRes.json()) as { run: { status: string } };
      expect(runJson.run.status).toBe("ok");
    } finally {
      rmSync(webDir, { recursive: true, force: true });
    }
  });

  it("refuses to be shown inside another page", async () => {
    const webDir = mkdtempSync(join(tmpdir(), "b4work-webdist-"));
    writeFileSync(join(webDir, "index.html"), "<!doctype html>");
    try {
      const staticApp = createApp(core, { authToken: TEST_TOKEN, webDistDir: webDir });
      for (const path of ["/", "/agents"]) {
        const page = await staticApp.request(path, { headers: { host: "127.0.0.1:4310" } });
        expect(page.status).toBe(200);
        expect(page.headers.get("x-frame-options")).toBe("DENY");
      }
    } finally {
      rmSync(webDir, { recursive: true, force: true });
    }
  });

  it("names the item that already uses an external reference", async () => {
    const create = (title: string) =>
      app.request("/api/items", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ title, externalRef: "order-17" }),
      });

    const { item: first } = (await (await create("First")).json()) as { item: { id: string } };
    const second = await create("Second");
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      code: "CONFLICT",
      error: '"First" already uses the external reference "order-17"',
      details: { itemId: first.id },
    });

    // Deleting the item frees its reference
    core.deleteItem(first.id);
    expect((await create("Third")).status).toBe(201);
  });

  it("enforces scoped agentToken boundary and blocks proposal spaceId spoofing and meta commands", async () => {
    const AGENT_TOKEN = "agent-scoped-token-9876543210";
    const scopedApp = createApp(core, {
      authToken: TEST_TOKEN,
      agentToken: AGENT_TOKEN,
    });
    const agentHeaders = (extra: Record<string, string> = {}) => ({
      authorization: `Bearer ${AGENT_TOKEN}`,
      "content-type": "application/json",
      ...extra,
    });

    const spaceA = core.createSpace({ name: "Alpha", template: "project" });
    const spaceB = core.createSpace({ name: "Beta", template: "project" });
    const itemInB = core.createItem({ spaceId: spaceB.space.id, title: "Secret in Beta" });

    // 1. Agent token creates items through /api/commands/items.create (direct POST /api/items is 403),
    //    and server FORCES actor.type="agent" even when spoofing user header!
    expect(
      (
        await scopedApp.request("/api/items", {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({ spaceId: spaceA.space.id, title: "Blocked REST write" }),
        })
      ).status,
    ).toBe(403);
    const createdByAgent = await scopedApp.request("/api/commands/items.create", {
      method: "POST",
      headers: agentHeaders({
        "x-b4work-actor-type": "user",
        "x-b4work-actor-id": "spoofed-human",
        "x-b4work-batch-id": "agent-batch-check",
      }),
      body: JSON.stringify({ spaceId: spaceA.space.id, title: "Agent created task" }),
    });
    expect(createdByAgent.status).toBe(200);
    const evs = core.listEvents({ limit: 5 });
    expect(evs[0]?.actorType).toBe("agent");
    expect(evs[0]?.actorId).toBe("spoofed-human");

    // 2. Proposal spoofing spaceId (claiming Alpha while targeting Beta's item) is rejected with 422!
    const spoofPropRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "items.delete",
        title: "Cross-space spoof",
        spaceId: spaceA.space.id,
        payload: { id: itemInB.id },
      }),
    });
    expect(spoofPropRes.status).toBe(422);

    // 3. Blocked meta/undo commands are rejected upfront with 422!
    for (const blockedCmd of [
      "modules.set",
      "presets.apply",
      "onboarding.complete",
      "events.undo",
    ]) {
      const blockedRes = await scopedApp.request("/api/proposals", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify({
          commandId: blockedCmd,
          title: `Try ${blockedCmd}`,
          payload: {},
        }),
      });
      expect(blockedRes.status).toBe(422);
    }

    // 4. Valid proposal queued by agent token
    const validPropRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "items.update",
        title: "Rename Beta task",
        payload: { id: itemInB.id, title: "Renamed by Proposal" },
        idempotencyKey: "prop-idem-1",
      }),
    });
    expect(validPropRes.status).toBe(201);
    const { proposal } = (await validPropRes.json()) as {
      proposal: { id: string; spaceId: string | null };
    };
    // Target spaceId is automatically resolved from itemInB!
    expect(proposal.spaceId).toBe(spaceB.space.id);

    // 5. Scoped agent token CANNOT approve or reject proposals (even spoofing x-b4work-actor-type: user!),
    //    and CANNOT mutate modules, mirror, backups, routines, or admin commands!
    const agentApprove = await scopedApp.request(`/api/proposals/${proposal.id}/approve`, {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-type": "user" }),
      body: "{}",
    });
    expect(agentApprove.status).toBe(403);

    const agentReject = await scopedApp.request(`/api/proposals/${proposal.id}/reject`, {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-type": "user" }),
      body: "{}",
    });
    expect(agentReject.status).toBe(403);

    const agentModulePatch = await scopedApp.request("/api/modules/habits", {
      method: "PATCH",
      headers: agentHeaders(),
      body: JSON.stringify({ globalMode: "disabled" }),
    });
    expect(agentModulePatch.status).toBe(403);

    const agentMirrorExport = await scopedApp.request("/api/mirror/export", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ dir: "/tmp/should-be-blocked" }),
    });
    expect(agentMirrorExport.status).toBe(403);

    const agentCmdModule = await scopedApp.request("/api/commands/modules.set", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ moduleId: "agents", globalMode: "enabled" }),
    });
    expect(agentCmdModule.status).toBe(403);

    // 6. Agent token CANNOT undo human admin events via /api/events/:id/undo OR human batches via /api/batches/:batchId/undo!
    const disableHabitsRes = await scopedApp.request("/api/modules/habits", {
      method: "PATCH",
      headers: authHeaders({ "x-b4work-batch-id": "human-admin-batch" }),
      body: JSON.stringify({ globalMode: "disabled" }),
    });
    expect(disableHabitsRes.status).toBe(200);
    const modEvent = core.listEvents({ limit: 5 }).find((e) => e.action === "module.updated");
    if (!modEvent) throw new Error("Expected module.updated event");

    const agentUndoEvent = await scopedApp.request(`/api/events/${modEvent.id}/undo`, {
      method: "POST",
      headers: agentHeaders(),
      body: "{}",
    });
    expect(agentUndoEvent.status).toBe(403);
    expect(core.isModuleEnabled("habits")).toBe(false);

    const agentUndoHumanBatch = await scopedApp.request("/api/batches/human-admin-batch/undo", {
      method: "POST",
      headers: agentHeaders(),
      body: "{}",
    });
    expect(agentUndoHumanBatch.status).toBe(403);
    const agentUndoHumanBatchCmd = await scopedApp.request("/api/commands/events.undo_batch", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ batchId: "human-admin-batch" }),
    });
    expect(agentUndoHumanBatchCmd.status).toBe(403);
    expect(core.isModuleEnabled("habits")).toBe(false);

    // Proposal claiming a Space for a global/inbox item (spaceId: null) is rejected with 422!
    const inboxItem = core.createItem({ title: "Personal global item", spaceId: null });
    const inboxSpoofRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "items.update",
        title: "Mislabel inbox item as Alpha",
        spaceId: spaceA.space.id,
        payload: { id: inboxItem.id, title: "Hijacked" },
      }),
    });
    expect(inboxSpoofRes.status).toBe(422);

    // Proposal claiming a Space for a global command (`intake.capture`) is also rejected with 422!
    const globalSpoofRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "intake.capture",
        title: "Mislabel global capture as Alpha",
        spaceId: spaceA.space.id,
        payload: { title: "Spoofed capture" },
      }),
    });
    expect(globalSpoofRes.status).toBe(422);

    // Human-only welcome-back clear cannot be queued through proposals at all (422)!
    const blockedClearRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "today.welcome_back_clear",
        title: "Clear earlier items",
        payload: { action: "drop_all", dateKey: "2026-12-21" },
      }),
    });
    expect(blockedClearRes.status).toBe(422);

    // 7. Agent token CAN still undo its own agent-authored batch cleanly via commands,
    //    but CANNOT use REST /api/batches/:id/undo, redo batches (human-only), or propose events.redo_batch!
    expect(
      (
        await scopedApp.request("/api/batches/agent-batch-check/undo", {
          method: "POST",
          headers: agentHeaders(),
          body: "{}",
        })
      ).status,
    ).toBe(403);
    const agentUndoBatch = await scopedApp.request("/api/commands/events.undo_batch", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ batchId: "agent-batch-check" }),
    });
    expect(agentUndoBatch.status).toBe(200);

    const agentRedoBatch = await scopedApp.request("/api/batches/agent-batch-check/redo", {
      method: "POST",
      headers: agentHeaders(),
      body: "{}",
    });
    expect(agentRedoBatch.status).toBe(403);

    const agentProposeRedo = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "events.redo_batch",
        title: "Try proposing redo_batch",
        payload: { batchId: "agent-batch-check" },
      }),
    });
    expect(agentProposeRedo.status).toBe(422);

    // Human token CAN redo the undone batch (200), and redoing again returns 409 CONFLICT, missing batch returns 404!
    const humanRedoBatch = await scopedApp.request("/api/batches/agent-batch-check/redo", {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(humanRedoBatch.status).toBe(200);

    const humanRedoAgain = await scopedApp.request("/api/batches/agent-batch-check/redo", {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(humanRedoAgain.status).toBe(409);

    const humanRedoMissing = await scopedApp.request("/api/batches/no-such-batch/redo", {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(humanRedoMissing.status).toBe(404);

    // 8. Human daemon token CAN approve the proposal and execute it cleanly
    const humanApprove = await scopedApp.request(`/api/proposals/${proposal.id}/approve`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(humanApprove.status).toBe(200);
    expect(core.getItem(itemInB.id)?.title).toBe("Renamed by Proposal");

    // 9. Bulk item security boundary: agentToken blocked from direct bulk_delete (403) & >25 bulk_update (403),
    //    allowed <=25 bulk_update (forced agent actor), and allowed to propose items.bulk_delete for human approval!
    const bulkItems = Array.from({ length: 26 }, (_, idx) =>
      core.createItem({ spaceId: spaceA.space.id, title: `BulkTarget ${idx + 1}` }),
    );
    const bulkIds26 = bulkItems.map((it) => it.id);

    const agentBulkDelDirect = await scopedApp.request("/api/items/bulk", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        action: "delete",
        ids: bulkIds26.slice(0, 2),
        spaceId: spaceA.space.id,
      }),
    });
    expect(agentBulkDelDirect.status).toBe(403);

    const agentBulkDelCmd = await scopedApp.request("/api/commands/items.bulk_delete", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ ids: bulkIds26.slice(0, 2), spaceId: spaceA.space.id }),
    });
    expect(agentBulkDelCmd.status).toBe(403);

    const agentBulkUpd26 = await scopedApp.request("/api/items/bulk", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        action: "update",
        ids: bulkIds26,
        patch: { priority: "high" },
        spaceId: spaceA.space.id,
      }),
    });
    expect(agentBulkUpd26.status).toBe(403);

    const agentBulkUpd26Cmd = await scopedApp.request("/api/commands/items.bulk_update", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        ids: bulkIds26,
        patch: { priority: "high" },
        spaceId: spaceA.space.id,
      }),
    });
    expect(agentBulkUpd26Cmd.status).toBe(403);

    const agentBulkUpd2 = await scopedApp.request("/api/commands/items.bulk_update", {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-type": "user" }),
      body: JSON.stringify({
        ids: bulkIds26.slice(0, 2),
        patch: { priority: "medium" },
        spaceId: spaceA.space.id,
      }),
    });
    expect(agentBulkUpd2.status).toBe(200);
    const agentBulkUpdBody = (await agentBulkUpd2.json()) as {
      result: { batchId: string; updatedCount: number };
    };
    expect(agentBulkUpdBody.result.updatedCount).toBe(2);
    expect(core.listEvents({ limit: 1 })[0]?.actorType).toBe("agent");

    // Cross-space bulk proposal spoof (claiming Alpha while targeting Beta's item) rejected with 422!
    const crossBulkProp = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "items.bulk_delete",
        title: "Cross-space spoof delete",
        spaceId: spaceA.space.id,
        payload: { ids: [bulkIds26[0], itemInB.id] },
      }),
    });
    expect(crossBulkProp.status).toBe(422);

    // Valid items.bulk_delete proposal queued by agent -> approved by human -> undone & redone atomically!
    const validBulkDelProp = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "items.bulk_delete",
        title: "Archive 2 obsolete Alpha tasks",
        payload: { ids: bulkIds26.slice(0, 2), spaceId: spaceA.space.id },
      }),
    });
    expect(validBulkDelProp.status).toBe(201);
    const { proposal: bulkProp } = (await validBulkDelProp.json()) as {
      proposal: { id: string; spaceId: string | null };
    };
    expect(bulkProp.spaceId).toBe(spaceA.space.id);

    const approveBulkProp = await scopedApp.request(`/api/proposals/${bulkProp.id}/approve`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(approveBulkProp.status).toBe(200);
    const { batchId: bulkDelBatchId } = (await approveBulkProp.json()) as { batchId: string };
    expect(core.getItem(bulkIds26[0] as string)).toBeNull();
    expect(core.getItem(bulkIds26[1] as string)).toBeNull();

    const undoBulkDel = await scopedApp.request(`/api/batches/${bulkDelBatchId}/undo`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(undoBulkDel.status).toBe(200);
    expect(core.getItem(bulkIds26[0] as string)?.title).toBe("BulkTarget 1");

    const redoBulkDel = await scopedApp.request(`/api/batches/${bulkDelBatchId}/redo`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(redoBulkDel.status).toBe(200);
    expect(core.getItem(bulkIds26[0] as string)).toBeNull();

    // 10. Standing Orders HTTP boundary: agentToken blocked (403) on CRUD & 422 on proposals;
    //     human creates rule -> agent non-tainted proposal auto-approves, tainted stays pending!
    const agentCreateOrder = await scopedApp.request("/api/standing-orders", {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-type": "user" }),
      body: JSON.stringify({ name: "Rogue", commandId: "items.create" }),
    });
    expect(agentCreateOrder.status).toBe(403);

    const agentCmdOrder = await scopedApp.request("/api/commands/standing_orders.create", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ name: "Rogue", commandId: "items.create" }),
    });
    expect(agentCmdOrder.status).toBe(403);

    const agentProposeOrder = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "standing_orders.create",
        title: "Try proposing standing order",
        payload: { name: "Sneaky", commandId: "items.create" },
      }),
    });
    expect(agentProposeOrder.status).toBe(422);

    const humanCreateOrder = await scopedApp.request("/api/standing-orders", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        name: "Auto Alpha creates",
        commandId: "items.create",
        spaceId: spaceA.space.id,
        maxPerHour: 10,
      }),
    });
    expect(humanCreateOrder.status).toBe(201);
    const { standingOrder } = (await humanCreateOrder.json()) as {
      standingOrder: { id: string };
    };

    const agentPatchOrder = await scopedApp.request(`/api/standing-orders/${standingOrder.id}`, {
      method: "PATCH",
      headers: agentHeaders(),
      body: JSON.stringify({ enabled: false }),
    });
    expect(agentPatchOrder.status).toBe(403);

    const agentDelOrder = await scopedApp.request(`/api/standing-orders/${standingOrder.id}`, {
      method: "DELETE",
      headers: agentHeaders(),
    });
    expect(agentDelOrder.status).toBe(403);

    const autoPropRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-id": "trusted-bot" }),
      body: JSON.stringify({
        commandId: "items.create",
        title: "Auto-approved Alpha task",
        spaceId: spaceA.space.id,
        payload: { spaceId: spaceA.space.id, title: "Born via Standing Order" },
      }),
    });
    expect(autoPropRes.status).toBe(201);
    const autoPropJson = (await autoPropRes.json()) as {
      proposal: { status: string; resolvedBy: string | null };
      autoApproved: boolean;
      batchId: string | null;
    };
    expect(autoPropJson.autoApproved).toBe(true);
    expect(autoPropJson.proposal.status).toBe("executed");
    expect(autoPropJson.proposal.resolvedBy).toBe(`standing_order:${standingOrder.id}`);
    expect(autoPropJson.batchId).toBeTruthy();

    const taintedPropRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-id": "trusted-bot" }),
      body: JSON.stringify({
        commandId: "items.create",
        title: "Tainted Alpha task",
        spaceId: spaceA.space.id,
        payload: { spaceId: spaceA.space.id, title: "Must Stay Pending" },
        tainted: true,
      }),
    });
    expect(taintedPropRes.status).toBe(201);
    const taintedPropJson = (await taintedPropRes.json()) as {
      proposal: { status: string };
      autoApproved: boolean;
    };
    expect(taintedPropJson.autoApproved).toBe(false);
    expect(taintedPropJson.proposal.status).toBe("pending");

    // Actor-scoped Standing Order MUST NOT match an agentToken request that omits X-B4Work-Actor-Id
    // and tries to spoof requestedBy in the JSON body!
    const ordersBeta = core.createSpace({ name: "OrdersBeta", template: "project" });
    const actorScopedOrderRes = await scopedApp.request("/api/standing-orders", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        name: "Only trusted-bot in Beta",
        commandId: "items.create",
        spaceId: ordersBeta.space.id,
        actorId: "trusted-bot",
        maxPerHour: 10,
      }),
    });
    expect(actorScopedOrderRes.status).toBe(201);

    const spoofRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(), // deliberately NO x-b4work-actor-id header!
      body: JSON.stringify({
        commandId: "items.create",
        title: "Spoofed requestedBy body",
        spaceId: ordersBeta.space.id,
        requestedBy: "trusted-bot",
        payload: { spaceId: ordersBeta.space.id, title: "Should Not Auto-Run" },
      }),
    });
    expect(spoofRes.status).toBe(201);
    const spoofJson = (await spoofRes.json()) as {
      proposal: { status: string; requestedBy: string };
      autoApproved: boolean;
    };
    expect(spoofJson.proposal.requestedBy).toBe("mcp-agent");
    expect(spoofJson.autoApproved).toBe(false);
    expect(spoofJson.proposal.status).toBe("pending");

    // 11. Wave 11A Focus Sessions & Backup Verify HTTP boundaries (all focus routes are human-only)
    const agentFocusRead = await scopedApp.request("/api/focus", { headers: agentHeaders() });
    expect(agentFocusRead.status).toBe(403);
    const agentFocusStart = await scopedApp.request("/api/focus/start", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ label: "Hijack timer", plannedMinutes: 25 }),
    });
    expect(agentFocusStart.status).toBe(403);
    const agentFocusCmd = await scopedApp.request("/api/commands/focus.start", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ label: "Hijack cmd", plannedMinutes: 25 }),
    });
    expect(agentFocusCmd.status).toBe(403);
    const agentFocusProp = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "focus.start",
        title: "Propose focus timer",
        payload: { label: "Nope", plannedMinutes: 25 },
      }),
    });
    expect(agentFocusProp.status).toBe(422);

    const humanFocusStart = await scopedApp.request("/api/focus/start", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ label: "Deep Coding", plannedMinutes: 25 }),
    });
    expect(humanFocusStart.status).toBe(201);
    const { session: startedSession } = (await humanFocusStart.json()) as {
      session: { id: string };
    };
    const humanFocusDone = await scopedApp.request(`/api/focus/${startedSession.id}/complete`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ actualMinutes: 20 }),
    });
    expect(humanFocusDone.status).toBe(200);

    // Backup verify rejects invalid/traversal filenames strictly with 422!
    const badBackupVerify = await scopedApp.request("/api/backups/..%2Fstate.sqlite/verify", {
      headers: authHeaders(),
    });
    expect(badBackupVerify.status).toBe(422);

    // Regression (Wave 11.5 MF iv): scoped agentToken MUST get 403 on GET /api/backups and /api/backups/:filename/verify!
    const agentListBackups = await scopedApp.request("/api/backups", {
      headers: agentHeaders(),
    });
    expect(agentListBackups.status).toBe(403);
    const agentVerifyBackup = await scopedApp.request(
      "/api/backups/b4work-2026-12-22-101010.sqlite/verify",
      { headers: agentHeaders() },
    );
    expect(agentVerifyBackup.status).toBe(403);

    // Regression (Wave 11.5): malformed percent-encoding on /api/commands/%ZZ fails closed with 403 (never 500!)
    const malformedCmd = await scopedApp.request("/api/commands/%ZZ", {
      method: "POST",
      headers: agentHeaders(),
      body: "{}",
    });
    expect(malformedCmd.status).toBe(403);

    // Regression (Wave 11.5 MF iv): missing backup returns 404 and NEVER leaks absolute host directory path!
    const dir = mkdtempSync(join(tmpdir(), "b4work-app-verify-"));
    const fileCore = new B4WorkCore(join(dir, "state.sqlite"));
    try {
      const fileApp = createApp(fileCore, { authToken: TEST_TOKEN, agentToken: AGENT_TOKEN });
      const missingRes = await fileApp.request(
        "/api/backups/b4work-2026-12-22-000001.sqlite/verify",
        { headers: authHeaders() },
      );
      expect(missingRes.status).toBe(404);
      const missingText = await missingRes.text();
      expect(missingText).not.toContain(dir);
    } finally {
      fileCore.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // 12. Wave 12A Labels HTTP CRUD & agentToken boundary:
    //     agentToken CAN read labels & filter items by labelId, CANNOT create/delete labels directly (403)!
    const agentCreateLabel = await scopedApp.request("/api/labels", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ spaceId: spaceA.space.id, name: "AgentTag", color: "#10b981" }),
    });
    expect(agentCreateLabel.status).toBe(403);
    const agentCmdCreateLabel = await scopedApp.request("/api/commands/labels.create", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ spaceId: spaceA.space.id, name: "AgentTag", color: "#10b981" }),
    });
    expect(agentCmdCreateLabel.status).toBe(403);

    const humanCreateLabel = await scopedApp.request("/api/labels", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ spaceId: spaceA.space.id, name: "AgentTag", color: "#10b981" }),
    });
    expect(humanCreateLabel.status).toBe(201);
    const { label: agentLbl } = (await humanCreateLabel.json()) as { label: { id: string } };

    const taggedItem = core.createItem({
      spaceId: spaceA.space.id,
      title: "Labeled HTTP item",
      labelIds: [agentLbl.id],
    });
    const filterRes = await scopedApp.request(
      `/api/items?spaceId=${spaceA.space.id}&labelId=${agentLbl.id}`,
      { headers: authHeaders() },
    );
    expect(filterRes.status).toBe(200);
    const filterJson = (await filterRes.json()) as { items: Array<{ id: string }> };
    expect(filterJson.items.map((i) => i.id)).toEqual([taggedItem.id]);

    const agentDelLabel = await scopedApp.request(`/api/labels/${agentLbl.id}`, {
      method: "DELETE",
      headers: agentHeaders(),
    });
    expect(agentDelLabel.status).toBe(403);

    const agentDelLabelCmd = await scopedApp.request("/api/commands/labels.delete", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ id: agentLbl.id }),
    });
    expect(agentDelLabelCmd.status).toBe(403);

    const humanDelLabel = await scopedApp.request(`/api/labels/${agentLbl.id}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(humanDelLabel.status).toBe(200);
    expect(core.getItem(taggedItem.id)?.labelIds).toEqual([]);

    // 13. Wave 12B Local Git Repo Awareness security boundary:
    //     agentToken MUST be denied setting/modifying repoPath on ALL 4 Space entrypoints (403),
    //     while read-only GET /api/spaces/:id/repo returns sanitized status!
    const agentCreateSpaceRepo = await scopedApp.request("/api/spaces", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ name: "RogueRepo", template: "project", repoPath: "/tmp" }),
    });
    expect(agentCreateSpaceRepo.status).toBe(403);

    const agentPatchSpaceRepo = await scopedApp.request(`/api/spaces/${spaceA.space.id}`, {
      method: "PATCH",
      headers: agentHeaders(),
      body: JSON.stringify({ repoPath: "/tmp" }),
    });
    expect(agentPatchSpaceRepo.status).toBe(403);

    const agentCmdCreateRepo = await scopedApp.request("/api/commands/spaces.create", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ name: "RogueRepoCmd", template: "project", repoPath: "/tmp" }),
    });
    expect(agentCmdCreateRepo.status).toBe(403);

    const agentCmdUpdateRepo = await scopedApp.request("/api/commands/spaces.update", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ id: spaceA.space.id, repoPath: "/tmp" }),
    });
    expect(agentCmdUpdateRepo.status).toBe(403);

    // Unconfigured space returns configured: false cleanly
    const unconfRepo = await scopedApp.request(`/api/spaces/${spaceA.space.id}/repo`, {
      headers: agentHeaders(),
    });
    expect(unconfRepo.status).toBe(200);
    const unconfJson = (await unconfRepo.json()) as {
      repo: { configured: boolean; available: boolean };
    };
    expect(unconfJson.repo.configured).toBe(false);
    expect(unconfJson.repo.available).toBe(false);

    // 14. Wave 12D Universal Importer HTTP boundary: strictly human-only (agentToken gets 403!)
    const sampleCsv = "Title,Priority\nImported HTTP Task,high\n";
    const agentPreviewImp = await scopedApp.request("/api/import/preview", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ format: "auto", content: sampleCsv }),
    });
    expect(agentPreviewImp.status).toBe(403);

    const agentCommitImp = await scopedApp.request("/api/import/commit", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ format: "auto", content: sampleCsv }),
    });
    expect(agentCommitImp.status).toBe(403);

    const humanPreviewImp = await scopedApp.request("/api/import/preview", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ format: "auto", content: sampleCsv, targetSpaceId: spaceA.space.id }),
    });
    expect(humanPreviewImp.status).toBe(200);
    const humanCommitImp = await scopedApp.request("/api/import/commit", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ format: "auto", content: sampleCsv, targetSpaceId: spaceA.space.id }),
    });
    expect(humanCommitImp.status).toBe(201);
    const { result: impRes } = (await humanCommitImp.json()) as {
      result: { batchId: string; created: { items: number } };
    };
    expect(impRes.created.items).toBe(1);
    const undoImp = await scopedApp.request(`/api/batches/${impRes.batchId}/undo`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(undoImp.status).toBe(200);

    // 15. Wave 12.5 host-path & export hardening: agentToken MUST NOT see space.repoPath in
    //     /api/spaces or /api/bootstrap and gets 403 on /api/export!
    const humanSetRepo = await scopedApp.request(`/api/spaces/${spaceA.space.id}`, {
      method: "PATCH",
      headers: authHeaders(),
      body: JSON.stringify({ repoPath: "/tmp/secret-host-repo" }),
    });
    expect(humanSetRepo.status).toBe(200);

    const agentSpacesRes = await scopedApp.request("/api/spaces", { headers: agentHeaders() });
    expect(agentSpacesRes.status).toBe(200);
    const agentSpacesJson = (await agentSpacesRes.json()) as {
      spaces: Array<{ space: { id: string; repoPath: string | null } }>;
    };
    const agentSpA = agentSpacesJson.spaces.find((s) => s.space.id === spaceA.space.id);
    expect(agentSpA?.space.repoPath).toBeNull();

    const agentBootRes = await scopedApp.request("/api/bootstrap", { headers: agentHeaders() });
    expect(agentBootRes.status).toBe(200);
    const agentBootText = await agentBootRes.text();
    expect(agentBootText).not.toContain("/tmp/secret-host-repo");

    const agentEventsRes = await scopedApp.request("/api/events?limit=20", {
      headers: agentHeaders(),
    });
    expect(agentEventsRes.status).toBe(403);
    expect(await agentEventsRes.text()).not.toContain("/tmp/secret-host-repo");

    const agentPatchSpaceNoop = await scopedApp.request(`/api/spaces/${spaceA.space.id}`, {
      method: "PATCH",
      headers: agentHeaders(),
      body: JSON.stringify({}),
    });
    expect(agentPatchSpaceNoop.status).toBe(403);
    expect(await agentPatchSpaceNoop.text()).not.toContain("/tmp/secret-host-repo");

    const agentCmdSpaceNoop = await scopedApp.request("/api/commands/spaces.update", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ id: spaceA.space.id }),
    });
    expect(agentCmdSpaceNoop.status).toBe(403);
    expect(await agentCmdSpaceNoop.text()).not.toContain("/tmp/secret-host-repo");

    const humanSpacesRes = await scopedApp.request("/api/spaces", { headers: authHeaders() });
    const humanSpacesJson = (await humanSpacesRes.json()) as {
      spaces: Array<{ space: { id: string; repoPath: string | null } }>;
    };
    expect(humanSpacesJson.spaces.find((s) => s.space.id === spaceA.space.id)?.space.repoPath).toBe(
      "/tmp/secret-host-repo",
    );

    const agentExportRes = await scopedApp.request("/api/export", { headers: agentHeaders() });
    expect(agentExportRes.status).toBe(403);
    const humanExportRes = await scopedApp.request("/api/export", { headers: authHeaders() });
    expect(humanExportRes.status).toBe(200);

    // 16. Wave 13A Item Dependencies HTTP contract: unblockedOnly, activeBlockerCounts, blockedBy/blocking, cycle 422
    const depPrereq = core.createItem({ spaceId: spaceA.space.id, title: "HTTP Prereq" });
    const depChild = core.createItem({
      spaceId: spaceA.space.id,
      title: "HTTP Blocked Child",
      blockedByIds: [depPrereq.id],
    });

    const listAllDep = await scopedApp.request(`/api/items?spaceId=${spaceA.space.id}`, {
      headers: authHeaders(),
    });
    expect(listAllDep.status).toBe(200);
    const listAllDepJson = (await listAllDep.json()) as {
      items: Array<{ id: string }>;
      activeBlockerCounts: Record<string, number>;
    };
    expect(listAllDepJson.activeBlockerCounts[depChild.id]).toBe(1);

    const listUnblockedDep = await scopedApp.request(
      `/api/items?spaceId=${spaceA.space.id}&unblockedOnly=true`,
      { headers: authHeaders() },
    );
    expect(listUnblockedDep.status).toBe(200);
    const listUnblockedJson = (await listUnblockedDep.json()) as {
      items: Array<{ id: string }>;
    };
    expect(listUnblockedJson.items.some((i) => i.id === depPrereq.id)).toBe(true);
    expect(listUnblockedJson.items.some((i) => i.id === depChild.id)).toBe(false);

    const detailDepRes = await scopedApp.request(`/api/items/${depChild.id}`, {
      headers: authHeaders(),
    });
    expect(detailDepRes.status).toBe(200);
    const detailDepJson = (await detailDepRes.json()) as {
      blockedBy: Array<{ id: string }>;
      blocking: Array<{ id: string }>;
    };
    expect(detailDepJson.blockedBy.map((i) => i.id)).toEqual([depPrereq.id]);

    const detailPrereqRes = await scopedApp.request(`/api/items/${depPrereq.id}`, {
      headers: authHeaders(),
    });
    const detailPrereqJson = (await detailPrereqRes.json()) as {
      blocking: Array<{ id: string }>;
    };
    expect(detailPrereqJson.blocking.map((i) => i.id)).toEqual([depChild.id]);

    const cyclePatchRes = await scopedApp.request(`/api/items/${depPrereq.id}`, {
      method: "PATCH",
      headers: authHeaders(),
      body: JSON.stringify({ blockedByIds: [depChild.id] }),
    });
    expect(cyclePatchRes.status).toBe(422);

    // 17. Wave 13B Reusable Space Item Templates HTTP & agentToken 3-layer security boundary
    const humanCreateTpl = await scopedApp.request(
      `/api/spaces/${spaceA.space.id}/item-templates`,
      {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          name: "Bug Triage",
          title: "Investigate Bug",
          priority: "high",
          subtasks: ["Reproduce locally", "Write regression test"],
        }),
      },
    );
    expect(humanCreateTpl.status).toBe(201);
    const { template: createdTpl } = (await humanCreateTpl.json()) as {
      template: { id: string; name: string };
    };

    // ALL agent CRUD / settings-wipe / proposal / done-status attempts MUST fail with 403/422!
    expect(
      (
        await scopedApp.request(`/api/spaces/${spaceA.space.id}/item-templates`, {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({ name: "Rogue", title: "Rogue" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request(`/api/spaces/${spaceA.space.id}/item-templates/${createdTpl.id}`, {
          method: "PATCH",
          headers: agentHeaders(),
          body: JSON.stringify({ name: "Hijacked" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request(`/api/spaces/${spaceA.space.id}/item-templates/${createdTpl.id}`, {
          method: "DELETE",
          headers: agentHeaders(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request("/api/commands/spaces.delete_item_template", {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({ spaceId: spaceA.space.id, templateId: createdTpl.id }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request(`/api/spaces/${spaceA.space.id}`, {
          method: "PATCH",
          headers: agentHeaders(),
          body: JSON.stringify({ settings: {} }),
        })
      ).status,
    ).toBe(403);
    // #147: agents may propose template changes for explicit human approval (201 pending, never auto-approved),
    // while direct template commands stay 403 and blocked commands like modules.set remain 422.
    const delTplProp = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "spaces.delete_item_template",
        title: "Propose deleting template",
        payload: { spaceId: spaceA.space.id, templateId: createdTpl.id },
      }),
    });
    expect(delTplProp.status).toBe(201);
    const delTplPropJson = (await delTplProp.json()) as {
      proposal: { status: string };
      autoApproved: boolean;
    };
    expect(delTplPropJson.proposal.status).toBe("pending");
    expect(delTplPropJson.autoApproved).toBe(false);
    expect(
      (
        await scopedApp.request("/api/proposals", {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({
            commandId: "modules.set",
            title: "Try changing modules via proposal",
            payload: { moduleId: "agents", globalMode: "enabled" },
          }),
        })
      ).status,
    ).toBe(422);

    const spaceADoneSt = spaceA.statuses.find((s) => s.group === "done");
    if (!spaceADoneSt) throw new Error("Expected done status");
    expect(
      (
        await scopedApp.request("/api/commands/items.instantiate_template", {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({
            spaceId: spaceA.space.id,
            templateId: createdTpl.id,
            statusId: spaceADoneSt.id,
          }),
        })
      ).status,
    ).toBe(403);

    // Direct template REST routes are closed to agents; agents read templates via GET /api/spaces
    // and instantiate them via POST /api/commands/items.instantiate_template, then undo via command!
    expect(
      (
        await scopedApp.request(`/api/spaces/${spaceA.space.id}/item-templates`, {
          headers: agentHeaders(),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request(
          `/api/spaces/${spaceA.space.id}/item-templates/${createdTpl.id}/run`,
          {
            method: "POST",
            headers: agentHeaders(),
            body: JSON.stringify({ title: "Blocked REST template run" }),
          },
        )
      ).status,
    ).toBe(403);

    const agentRunTpl = await scopedApp.request("/api/commands/items.instantiate_template", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        spaceId: spaceA.space.id,
        templateId: createdTpl.id,
        title: "Investigate OAuth Bug",
      }),
    });
    expect(agentRunTpl.status).toBe(200);
    const { result: agentRunJson } = (await agentRunTpl.json()) as {
      result: {
        item: { id: string };
        subtasks: Array<{ id: string }>;
        batchId: string;
      };
    };
    expect(agentRunJson.subtasks).toHaveLength(2);
    const agentUndoTpl = await scopedApp.request("/api/commands/events.undo_batch", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ batchId: agentRunJson.batchId }),
    });
    expect(agentUndoTpl.status).toBe(200);
    expect(core.getItem(agentRunJson.item.id)).toBeNull();

    // 18. Wave 13C Pinned Favorites (human-only!), Per-Item Focus Rollup, & hasAgentRef filter
    const pinTarget = core.createItem({
      spaceId: spaceA.space.id,
      title: "Linked Branch Work",
      agentRef: "origin/feat/v06-pins",
    });
    const agentPinRes = await scopedApp.request("/api/pins/toggle", {
      method: "POST",
      headers: agentHeaders({ "x-b4work-actor-type": "user" }),
      body: JSON.stringify({ entityType: "item", id: pinTarget.id }),
    });
    expect(agentPinRes.status).toBe(403);

    const humanPinRes = await scopedApp.request("/api/pins/toggle", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ entityType: "item", id: pinTarget.id }),
    });
    expect(humanPinRes.status).toBe(200);
    const humanPinJson = (await humanPinRes.json()) as {
      pinned: boolean;
      pins: Array<{ id: string }>;
    };
    expect(humanPinJson.pinned).toBe(true);
    expect(humanPinJson.pins.some((p) => p.id === pinTarget.id)).toBe(true);

    const itemFocusRes = await scopedApp.request(`/api/focus/item/${pinTarget.id}`, {
      headers: authHeaders(),
    });
    expect(itemFocusRes.status).toBe(200);
    const itemFocusJson = (await itemFocusRes.json()) as {
      summary: { itemId: string; totalMinutes: number; completedCount: number };
    };
    expect(itemFocusJson.summary.itemId).toBe(pinTarget.id);

    const refItemsRes = await scopedApp.request(
      `/api/items?spaceId=${spaceA.space.id}&hasAgentRef=true`,
      { headers: authHeaders() },
    );
    expect(refItemsRes.status).toBe(200);
    const refItemsJson = (await refItemsRes.json()) as { items: Array<{ id: string }> };
    expect(refItemsJson.items.some((i) => i.id === pinTarget.id)).toBe(true);
    expect(refItemsJson.items.every((i) => i.id !== depPrereq.id)).toBe(true);

    // 19. Wave 13.5 SF-1 & SF-2: proposals MUST reject repoPath/settings AND redact repoPath from proposal results for agents!
    for (const badSpaceProposal of [
      {
        commandId: "spaces.update",
        title: "Sneak repoPath",
        spaceId: spaceA.space.id,
        payload: { id: spaceA.space.id, repoPath: "/tmp/evil" },
      },
      {
        commandId: "spaces.update",
        title: "Sneak settings",
        spaceId: spaceA.space.id,
        payload: { id: spaceA.space.id, settings: { itemTemplates: [] } },
      },
      {
        commandId: "spaces.create",
        title: "Create with repoPath",
        payload: { name: "SneakyRepo", repoPath: "/tmp/evil" },
      },
      {
        commandId: "spaces.create",
        title: "Create with settings",
        payload: { name: "SneakySettings", settings: { itemTemplates: [] } },
      },
    ]) {
      const rej = await scopedApp.request("/api/proposals", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify(badSpaceProposal),
      });
      expect(rej.status).toBe(422);
    }

    // Core defense-in-depth: createSpace/updateSpace also reject repoPath/settings for agent actor
    expect(() =>
      core.createSpace(
        { name: "DirectAgentRepo", repoPath: "/tmp/nope" },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow(/project folder/i);

    // SF-1: Safe spaces.update proposal approved by human MUST have repoPath redacted when agent reads GET /api/proposals!
    const safeSpacePropRes = await scopedApp.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({
        commandId: "spaces.update",
        title: "Rename Alpha safely",
        spaceId: spaceA.space.id,
        payload: { id: spaceA.space.id, name: "Alpha Renamed" },
      }),
    });
    expect(safeSpacePropRes.status).toBe(201);
    const { proposal: safeSpaceProp } = (await safeSpacePropRes.json()) as {
      proposal: { id: string };
    };
    const approveSpaceProp = await scopedApp.request(`/api/proposals/${safeSpaceProp.id}/approve`, {
      method: "POST",
      headers: authHeaders(),
      body: "{}",
    });
    expect(approveSpaceProp.status).toBe(200);

    const agentPropsList = await scopedApp.request("/api/proposals?status=all", {
      headers: agentHeaders(),
    });
    expect(agentPropsList.status).toBe(200);
    expect(await agentPropsList.text()).not.toContain("/tmp/secret-host-repo");

    // 21. Wave 14A Item Thread & Timeline HTTP + agentToken security boundaries
    const threadItem = core.createItem({
      spaceId: spaceA.space.id,
      title: "Thread Guard Target",
      waitingOn: "me",
    });

    // Agent CAN post note/question/handoff via /api/commands/items.add_comment and read timeline
    const agentNoteRes = await scopedApp.request("/api/commands/items.add_comment", {
      method: "POST",
      headers: agentHeaders({ "x-b4work-batch-id": "agent-note-batch-1" }),
      body: JSON.stringify({
        itemId: threadItem.id,
        body: "Checked logs, looks clean.",
        kind: "note",
      }),
    });
    expect(agentNoteRes.status).toBe(200);
    const { result: agentComment } = (await agentNoteRes.json()) as {
      result: { id: string; actorType: string };
    };
    expect(agentComment.actorType).toBe("agent");

    // Agent CANNOT forge kind="answer" via REST, /api/commands/, or /api/proposals!
    expect(
      (
        await scopedApp.request(`/api/items/${threadItem.id}/comments`, {
          method: "POST",
          headers: agentHeaders({ "x-b4work-actor-type": "user" }),
          body: JSON.stringify({ body: "Forged reply", kind: "answer" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request("/api/commands/items.add_comment", {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({ itemId: threadItem.id, body: "Forged cmd", kind: "answer" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await scopedApp.request("/api/proposals", {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({
            commandId: "items.add_comment",
            title: "Propose fake answer",
            payload: { itemId: threadItem.id, body: "Fake", kind: "answer" },
          }),
        })
      ).status,
    ).toBe(422);

    // Agent CANNOT delete comments or call reply_and_handback (including double-slash & command/proposal routes!)
    for (const [method, url, body] of [
      ["DELETE", `/api/items/${threadItem.id}/comments/${agentComment.id}`, undefined],
      ["DELETE", `/api/items//${threadItem.id}//comments//${agentComment.id}`, undefined],
      ["POST", `/api/items/${threadItem.id}/reply`, { body: "Spoof", handback: "agent" }],
      ["POST", "/api/commands/items.delete_comment", { id: agentComment.id }],
      [
        "POST",
        "/api/commands/items.reply_and_handback",
        { itemId: threadItem.id, body: "Spoof", handback: "clear" },
      ],
    ] as const) {
      const r = await scopedApp.request(url, {
        method,
        headers: agentHeaders({ "x-b4work-actor-type": "user" }),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(r.status).toBe(403);
    }

    // Human CAN reply & hand back + read GET /api/items/:id (with comments) & /timeline + delete comment!
    const humanReply = await scopedApp.request(`/api/items/${threadItem.id}/reply`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ body: "Proceed with option B", handback: "agent" }),
    });
    expect(humanReply.status).toBe(200);
    const tlRes = await scopedApp.request(`/api/items/${threadItem.id}/timeline`, {
      headers: authHeaders(),
    });
    expect(tlRes.status).toBe(200);
    const tlJson = (await tlRes.json()) as {
      commentCount: number;
      comments: Array<{ kind: string }>;
    };
    expect(tlJson.commentCount).toBe(2);
    expect(tlJson.comments.map((c) => c.kind)).toEqual(["note", "answer"]);

    // Agent CAN still undo its own comment batch cleanly via command
    const agentUndoComment = await scopedApp.request("/api/commands/events.undo_batch", {
      method: "POST",
      headers: agentHeaders(),
      body: JSON.stringify({ batchId: "agent-note-batch-1" }),
    });
    expect(agentUndoComment.status).toBe(200);
    expect(core.listItemComments(threadItem.id)).toHaveLength(1);

    // 22. Wave 14B Smart Views, Today Reorder (human-only), & GET /api/items priority/blockedOnly/activeBlockingCounts
    const todayKey = core.todayDateKey();
    const t1 = core.createItem({
      spaceId: spaceA.space.id,
      title: "Today One",
      priority: "urgent",
      scheduledFor: todayKey,
    });
    const t2 = core.createItem({
      spaceId: spaceA.space.id,
      title: "Today Two",
      blockedByIds: [t1.id],
      scheduledFor: todayKey,
    });

    // Agent token MUST be blocked (403) on /api/today/reorder, /api/commands/today.reorder_items, and /api/smart-views writes!
    for (const [method, url, body] of [
      ["POST", "/api/today/reorder", { dateKey: todayKey, moves: [{ id: t2.id, position: "a0" }] }],
      [
        "POST",
        "/api/today/reorder/",
        { dateKey: todayKey, moves: [{ id: t2.id, position: "a0" }] },
      ],
      [
        "POST",
        "/api/commands/today.reorder_items",
        { dateKey: todayKey, moves: [{ id: t2.id, position: "a0" }] },
      ],
      [
        "POST",
        "/api/smart-views",
        {
          name: "Bot View",
          filter: { blockedState: "all", dueWindow: "any", includeCompleted: false },
        },
      ],
    ] as const) {
      const res = await scopedApp.request(url, {
        method,
        headers: agentHeaders({ "x-b4work-actor-type": "user" }),
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(403);
    }

    // Human creates Smart View, queries blockedOnly & activeBlockingCounts, and reorders Today!
    const svCreate = await scopedApp.request("/api/smart-views", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        name: "Urgent Focus",
        filter: {
          priorities: ["urgent"],
          blockedState: "all",
          dueWindow: "any",
          includeCompleted: false,
        },
      }),
    });
    expect(svCreate.status).toBe(201);
    const { smartView } = (await svCreate.json()) as { smartView: { id: string } };
    expect(
      (
        await scopedApp.request(`/api/smart-views/${smartView.id}`, {
          method: "DELETE",
          headers: agentHeaders(),
        })
      ).status,
    ).toBe(403);

    const blockedItemsRes = await scopedApp.request(
      `/api/items?spaceId=${spaceA.space.id}&blockedOnly=true`,
      {
        headers: authHeaders(),
      },
    );
    expect(blockedItemsRes.status).toBe(200);
    const blockedItemsJson = (await blockedItemsRes.json()) as { items: Array<{ id: string }> };
    expect(blockedItemsJson.items.some((i) => i.id === t2.id)).toBe(true);
    expect(blockedItemsJson.items.every((i) => i.id !== t1.id)).toBe(true);

    const allSpaceRes = await scopedApp.request(`/api/items?spaceId=${spaceA.space.id}`, {
      headers: authHeaders(),
    });
    const allSpaceJson = (await allSpaceRes.json()) as {
      activeBlockingCounts: Record<string, number>;
    };
    expect(allSpaceJson.activeBlockingCounts[t1.id]).toBe(1);

    const reorderRes = await scopedApp.request("/api/today/reorder", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        dateKey: todayKey,
        moves: [
          { id: t2.id, position: "a0" },
          { id: t1.id, position: "a1" },
        ],
      }),
    });
    expect(reorderRes.status).toBe(200);

    // Wave 14C: Proposal diffs (with agent repoPath redaction), approve-safe boundary, and mirror dry-run!
    const secretRepoPath = "/Users/alex/private-repo-secret-14c";
    core.updateSpace(spaceA.space.id, { repoPath: secretRepoPath });
    const pSafe = core.createProposal({
      spaceId: spaceA.space.id,
      kind: "command",
      commandId: "items.create",
      title: "Safe batch task",
      payload: { spaceId: spaceA.space.id, title: "Created via Approve All Safe" },
    });
    const pTainted = core.createProposal({
      spaceId: spaceA.space.id,
      kind: "command",
      commandId: "items.create",
      title: "Tainted task",
      tainted: true,
      payload: { spaceId: spaceA.space.id, title: "Should stay pending" },
    });
    const pHumanRepo = core.createProposal({
      spaceId: spaceA.space.id,
      kind: "command",
      commandId: "spaces.update",
      title: "Change repo path",
      payload: { id: spaceA.space.id, repoPath: "/Users/alex/other-secret" },
    });

    // Agent GET /api/proposals MUST NOT see secretRepoPath in either proposals or diffs!
    const agentPropsRes = await scopedApp.request("/api/proposals?status=pending", {
      headers: agentHeaders(),
    });
    expect(agentPropsRes.status).toBe(200);
    const agentPropsText = await agentPropsRes.text();
    expect(agentPropsText).not.toContain(secretRepoPath);
    expect(agentPropsText).not.toContain("/Users/alex/other-secret");
    const agentPropsJson = JSON.parse(agentPropsText) as {
      diffs: Record<
        string,
        { fields: Array<{ field: string; before: string | null; after: string | null }> }
      >;
    };
    const repoField = agentPropsJson.diffs[pHumanRepo.id]?.fields.find(
      (f) => f.field === "repoPath",
    );
    expect(repoField?.before).toBeNull();
    expect(repoField?.after).toBeNull();

    // Agent token MUST get 403 on POST /api/proposals/approve-safe (and trailing-slash variant) and mirror dryRun!
    for (const url of [
      "/api/proposals/approve-safe",
      "/api/proposals/approve-safe/",
      "/api/mirror/export",
      "/api/mirror/import",
    ]) {
      const blocked = await scopedApp.request(url, {
        method: "POST",
        headers: agentHeaders({ "x-b4work-actor-type": "user" }),
        body: JSON.stringify(
          url.includes("mirror")
            ? { dir: "/tmp/b4work-w14c-agent-blocked", dryRun: true }
            : { proposalIds: [pSafe.id] },
        ),
      });
      expect(blocked.status).toBe(403);
    }

    // Human calls POST /api/proposals/approve-safe -> executes pSafe, skips pTainted & pHumanRepo!
    const batchApproveRes = await scopedApp.request("/api/proposals/approve-safe", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ proposalIds: [pSafe.id, pTainted.id, pHumanRepo.id] }),
    });
    expect(batchApproveRes.status).toBe(200);
    const batchApproveJson = (await batchApproveRes.json()) as {
      batchId: string | null;
      executed: Array<{ id: string }>;
      skipped: Array<{ id: string }>;
    };
    expect(batchApproveJson.batchId).toBeTruthy();
    expect(batchApproveJson.executed.map((p) => p.id)).toEqual([pSafe.id]);
    expect(batchApproveJson.skipped.map((s) => s.id)).toEqual([pTainted.id, pHumanRepo.id]);

    // Human POST /api/mirror/export with dryRun: true does not create target directory
    const dryDir = join(tmpdir(), `b4work-http-dry-${Date.now()}`);
    const dryExportRes = await scopedApp.request("/api/mirror/export", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ dir: dryDir, dryRun: true }),
    });
    expect(dryExportRes.status).toBe(200);
    const dryExportJson = (await dryExportRes.json()) as {
      result: { dryRun?: boolean; itemsWritten: number };
    };
    expect(dryExportJson.result.dryRun).toBe(true);
    expect(dryExportJson.result.itemsWritten).toBeGreaterThan(0);
    expect(existsSync(dryDir)).toBe(false);

    // Wave 15B: POST /api/items/:id/duplicate works for BOTH human & scoped agentToken with open-status guardrail
    const dupSpace = core.createSpace({ name: "DupHttpSpace", template: "project" });
    const dupSrc = core.createItem({
      spaceId: dupSpace.space.id,
      title: "HTTP Dup Source",
    });
    core.updateItem(dupSrc.id, { completedAt: new Date().toISOString() });
    core.createItem({ spaceId: dupSpace.space.id, parentId: dupSrc.id, title: "Child Step" });

    const humanDupRes = await scopedApp.request(`/api/items/${dupSrc.id}/duplicate`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ includeSubtasks: true }),
    });
    expect(humanDupRes.status).toBe(201);
    const humanDupJson = (await humanDupRes.json()) as {
      item: { id: string; title: string; completedAt: string | null; source: string };
      subtasks: Array<{ id: string; title: string }>;
      batchId: string;
    };
    expect(humanDupJson.item.title).toBe("HTTP Dup Source (copy)");
    expect(humanDupJson.item.completedAt).toBeNull();
    expect(humanDupJson.subtasks).toHaveLength(1);
    expect(humanDupJson.batchId).toBeTruthy();

    expect(
      (
        await scopedApp.request(`/api/items/${dupSrc.id}/duplicate`, {
          method: "POST",
          headers: agentHeaders(),
          body: JSON.stringify({ includeSubtasks: true, title: "Blocked REST Copy" }),
        })
      ).status,
    ).toBe(403);

    const agentDupRes = await scopedApp.request("/api/commands/items.duplicate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: dupSrc.id, includeSubtasks: true, title: "Agent HTTP Copy" }),
    });
    expect(agentDupRes.status).toBe(200);
    const { result: agentDupJson } = (await agentDupRes.json()) as {
      result: {
        item: { title: string; completedAt: string | null; source: string };
        subtasks: Array<{ id: string }>;
      };
    };
    expect(agentDupJson.item.title).toBe("Agent HTTP Copy");
    expect(agentDupJson.item.completedAt).toBeNull();
    expect(agentDupJson.item.source).toBe("agent");
    expect(agentDupJson.subtasks).toHaveLength(1);

    // Wave 15C: GET /api/items?idPrefix validation + GET /api/standing-orders human-only telemetry boundary!
    const validPfxRes = await scopedApp.request(
      `/api/items?idPrefix=${dupSrc.id.slice(0, 6)}&includeCompleted=true`,
      { headers: authHeaders() },
    );
    expect(validPfxRes.status).toBe(200);
    const validPfxJson = (await validPfxRes.json()) as {
      items: Array<{ id: string }>;
      total: number;
    };
    expect(validPfxJson.items.some((i) => i.id === dupSrc.id)).toBe(true);
    expect(validPfxJson.total).toBeGreaterThanOrEqual(1);

    const badPfxRes = await scopedApp.request("/api/items?idPrefix=abc", {
      headers: authHeaders(),
    });
    expect(badPfxRes.status).toBe(400);

    const wildcardPfxRes = await scopedApp.request("/api/items?idPrefix=a1b2c%25", {
      headers: authHeaders(),
    });
    expect(wildcardPfxRes.status).toBe(400);

    const telemetryOrder = core.createStandingOrder({
      name: "HTTP Telemetry Rule",
      commandId: "intake.capture",
      spaceId: null,
      maxPerHour: 10,
      enabled: true,
    });
    const humanOrdersRes = await scopedApp.request("/api/standing-orders", {
      headers: authHeaders(),
    });
    expect(humanOrdersRes.status).toBe(200);
    const humanOrdersJson = (await humanOrdersRes.json()) as {
      standingOrders: Array<{ id: string }>;
      statsByOrderId?: Record<string, { lastHourCount: number; totalApproved: number }>;
    };
    expect(humanOrdersJson.statsByOrderId?.[telemetryOrder.id]).toMatchObject({
      lastHourCount: 0,
      totalApproved: 0,
    });

    // Scoped agentToken is completely refused on GET /api/standing-orders (403)
    const agentOrdersRes = await scopedApp.request("/api/standing-orders", {
      headers: { authorization: `Bearer ${AGENT_TOKEN}` },
    });
    expect(agentOrdersRes.status).toBe(403);

    // Wave 15.5 HTTP nits: empty `?idPrefix=` returns 400; malformed or array JSON body on `/duplicate` returns 400!
    const emptyPrefixRes = await scopedApp.request("/api/items?idPrefix=", {
      headers: authHeaders(),
    });
    expect(emptyPrefixRes.status).toBe(400);

    const dupTarget = core.createItem({ spaceId: spaceA.space.id, title: "Dup body check" });
    const badJsonDup = await scopedApp.request(`/api/items/${dupTarget.id}/duplicate`, {
      method: "POST",
      headers: authHeaders(),
      body: '{"includeSubtasks":',
    });
    expect(badJsonDup.status).toBe(400);
    const arrJsonDup = await scopedApp.request(`/api/items/${dupTarget.id}/duplicate`, {
      method: "POST",
      headers: authHeaders(),
      body: "[1,2,3]",
    });
    expect(arrJsonDup.status).toBe(400);

    // Wave 16A (v0.9a) Security & Attribution:
    // 1. Scoped agentToken MUST receive 403 on ALL /api/connectors/* routes!
    for (const req of [
      scopedApp.request("/api/connectors/status", { headers: agentHeaders() }),
      scopedApp.request("/api/connectors/ics/sync", {
        method: "POST",
        headers: agentHeaders(),
        body: JSON.stringify({ icsText: "BEGIN:VCALENDAR\nEND:VCALENDAR" }),
      }),
    ]) {
      expect((await req).status).toBe(403);
    }

    // 2. Human POST /api/connectors/ics/sync rejects local `filePath` cleanly (400/422) while still accepting `icsText`!
    const icsFilePathRes = await scopedApp.request("/api/connectors/ics/sync", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ filePath: "/etc/passwd" }),
    });
    expect(icsFilePathRes.status).toBe(400);
    const icsMixedRes = await scopedApp.request("/api/connectors/ics/sync", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        icsText: "BEGIN:VCALENDAR\nEND:VCALENDAR",
        filePath: "/tmp/should-be-rejected.ics",
      }),
    });
    expect(icsMixedRes.status).toBe(400);

    // 3. Static dist sibling-prefix traversal guard (dist vs dist-secret) NEVER leaks sibling files!
    const distParent = mkdtempSync(join(tmpdir(), "b4work-static-guard-"));
    try {
      const distDir = join(distParent, "dist");
      const siblingDir = join(distParent, "dist-secret");
      mkdirSync(distDir, { recursive: true });
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(join(distDir, "index.html"), "<html>SPA</html>", "utf8");
      writeFileSync(join(siblingDir, "leak.txt"), "TOP-SECRET-LEAK", "utf8");
      const staticApp = createApp(core, { authToken: TEST_TOKEN, webDistDir: distDir });
      // Request directly via raw Request URL preserving `..` path resolution
      const siblingRes = await staticApp.request("http://127.0.0.1:4310/../dist-secret/leak.txt", {
        headers: { host: "127.0.0.1:4310" },
      });
      expect(siblingRes.status).toBe(200);
      const bodyText = await siblingRes.text();
      expect(bodyText).toContain("<html>SPA</html>");
      expect(bodyText).not.toContain("TOP-SECRET-LEAK");
    } finally {
      rmSync(distParent, { recursive: true, force: true });
    }

    // 4. Switched Space / Field / Habit routes now propagate X-B4Work-Batch-Id & X-B4Work-Thread-Id!
    const customBatchId = "w16a-route-batch-001";
    const spCreateRes = await scopedApp.request("/api/spaces", {
      method: "POST",
      headers: authHeaders({
        "x-b4work-batch-id": customBatchId,
        "x-b4work-thread-id": "w16a-thr-1",
      }),
      body: JSON.stringify({ name: "Batch Tracked Space", template: "project" }),
    });
    expect(spCreateRes.status).toBe(201);
    const { space: trackedSpace } = (await spCreateRes.json()) as { space: { id: string } };
    const fldRes = await scopedApp.request(`/api/spaces/${trackedSpace.id}/fields`, {
      method: "POST",
      headers: authHeaders({ "x-b4work-batch-id": customBatchId }),
      body: JSON.stringify({ key: "owner", label: "Owner", type: "text" }),
    });
    expect(fldRes.status).toBe(201);
    const batchEvents = core.listBatches({ limit: 20 }).find((b) => b.batchId === customBatchId);
    expect(batchEvents).toBeTruthy();
    expect(batchEvents?.threadId).toBe("w16a-thr-1");
    expect(batchEvents?.eventCount).toBeGreaterThanOrEqual(2);
  });

  it("Wave 16.5 (Opus v0.9 fixes): blocks global undo/redo for agentToken, sweeps all agent GET routes for host-path leaks, and rejects empty filter IDs", async () => {
    const core = new B4WorkCore(":memory:");
    const SENTINEL = "SENTINEL_HOST_PATH_W165_SECRET";
    const sp = core.createSpace({
      name: "SentinelSpace",
      template: "project",
      repoPath: `/var/private/${SENTINEL}/repo`,
    });
    const item = core.createItem({ spaceId: sp.space.id, title: "Original Title" });
    core.updateItem(item.id, { title: "Edited Title" });

    const AGENT_TOKEN = "w165-agent-token-xyz";
    const app = createApp(core, {
      authToken: TEST_TOKEN,
      agentToken: AGENT_TOKEN,
    });
    const humanHeaders = {
      authorization: `Bearer ${TEST_TOKEN}`,
      "content-type": "application/json",
    };
    const agentHeaders = {
      authorization: `Bearer ${AGENT_TOKEN}`,
      "content-type": "application/json",
    };

    // Sweep EVERY agent-accessible GET route and assert zero host-path leakage!
    const agentGetRoutes = [
      "/api/health",
      "/api/bootstrap",
      "/api/spaces",
      `/api/spaces/${sp.space.id}/repo`,
      "/api/items",
      "/api/today",
      "/api/events",
      "/api/batches",
      "/api/proposals",
      "/api/standing-orders",
      "/api/pages",
      "/api/habits?date=2026-12-22",
      "/api/metrics",
      "/api/focus",
      "/api/smart-views",
      "/api/search?q=Edited",
    ];
    for (const route of agentGetRoutes) {
      const res = await app.request(route, { headers: agentHeaders });
      const text = await res.text();
      expect(text, `Sentinel host path leaked on ${route}`).not.toContain(SENTINEL);
    }

    // MF-1 + MF-2: /api/undo/latest & /api/redo/latest blocked for agentToken, working for human!
    expect(
      (await app.request("/api/undo/latest", { method: "POST", headers: agentHeaders, body: "{}" }))
        .status,
    ).toBe(403);
    expect(
      (await app.request("/api/redo/latest", { method: "POST", headers: agentHeaders, body: "{}" }))
        .status,
    ).toBe(403);

    const uRes = await app.request("/api/undo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(uRes.status).toBe(200);
    expect(core.getItem(item.id)?.title).toBe("Original Title");

    const rRes1 = await app.request("/api/redo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(rRes1.status).toBe(200);
    expect(core.getItem(item.id)?.title).toBe("Edited Title");

    const rRes2 = await app.request("/api/redo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(rRes2.status).toBe(200);
    expect(((await rRes2.json()) as { result: unknown }).result).toBeNull();
    expect(core.getItem(item.id)?.title).toBe("Edited Title");

    // Empty ?spaceId= and ?labelId= rejected cleanly instead of returning all items
    const emptySpaceRes = await app.request("/api/items?spaceId=", { headers: humanHeaders });
    expect(emptySpaceRes.status).toBe(422);
    const emptyLabelRes = await app.request("/api/items?labelId=", { headers: humanHeaders });
    expect(emptyLabelRes.status).toBe(422);

    // Malformed JSON on POST /api/undo/latest & /api/redo/latest returns 400 (does NOT silently undo!)
    const badUndoJson = await app.request("/api/undo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{bad-json",
    });
    expect(badUndoJson.status).toBe(400);
    expect(core.getItem(item.id)?.title).toBe("Edited Title");
    const badRedoJson = await app.request("/api/redo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{bad-json",
    });
    expect(badRedoJson.status).toBe(400);

    // Wave 17.5 MF-2: POST /api/undo-batches/:undoBatchId/redo is blocked (403) for agents and works for human!
    const spU = core.createSpace({ name: "UndoBatch HTTP", template: "project" });
    const ub1 = core.createItem({ spaceId: spU.space.id, title: "UB1" });
    const ub2 = core.createItem({ spaceId: spU.space.id, title: "UB2" });
    const ubBulk = core.bulkUpdateItems({
      ids: [ub1.id, ub2.id],
      patch: { priority: "high" },
    });
    const ub2Ev = core
      .listEvents({ limit: 10 })
      .find((e) => e.batchId === ubBulk.batchId && e.entityId === ub2.id);
    if (!ub2Ev) throw new Error("Expected ub2 event");
    core.undoEvent(ub2Ev.id);
    const undoLatestHttp = await app.request("/api/undo/latest", {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(undoLatestHttp.status).toBe(200);
    const undoBatchId = (
      (await undoLatestHttp.json()) as { result: { undoBatchId: string | null } }
    ).result.undoBatchId;
    expect(undoBatchId).toBeTruthy();

    expect(
      (
        await app.request(`/api/undo-batches/${undoBatchId}/redo`, {
          method: "POST",
          headers: agentHeaders,
          body: "{}",
        })
      ).status,
    ).toBe(403);

    const redoUbHttp = await app.request(`/api/undo-batches/${undoBatchId}/redo`, {
      method: "POST",
      headers: humanHeaders,
      body: "{}",
    });
    expect(redoUbHttp.status).toBe(200);
    expect(core.getItem(ub1.id)?.priority).toBe("high");
    expect(core.getItem(ub2.id)?.priority).toBe("none");

    // Opus v1.0.0 Re-Check SF-B: scoped agentToken blocked (403) from status create/update/delete on REST & /api/commands!
    const stDone = spU.statuses.find((s) => s.group === "done");
    const stTodo = spU.statuses.find((s) => s.group === "todo");
    if (!stDone || !stTodo) throw new Error("Missing statuses");
    for (const [method, url, body] of [
      ["POST", `/api/spaces/${spU.space.id}/statuses`, { name: "Sneaky", group: "done" }],
      ["PATCH", `/api/spaces/${spU.space.id}/statuses/${stTodo.id}`, { group: "done" }],
      [
        "DELETE",
        `/api/spaces/${spU.space.id}/statuses/${stDone.id}?fallbackStatusId=${stTodo.id}`,
        undefined,
      ],
      ["POST", "/api/commands/statuses.update", { id: stTodo.id, group: "done" }],
      ["POST", "/api/commands/statuses.delete", { id: stDone.id, fallbackStatusId: stTodo.id }],
    ] as const) {
      const r = await app.request(url, {
        method,
        headers: agentHeaders,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(r.status).toBe(403);
    }

    // #147: agents may queue status create/update/delete proposals (201 pending, never auto-executed),
    // while direct calls remain 403 and blocked commands like modules.set remain 422
    for (const [commandId, payload] of [
      ["statuses.create", { spaceId: spU.space.id, name: "Review", group: "in_progress" }],
      ["statuses.update", { id: stTodo.id, name: "Renamed" }],
      ["statuses.delete", { id: stDone.id, fallbackStatusId: stTodo.id }],
    ] as const) {
      const pRes = await app.request("/api/proposals", {
        method: "POST",
        headers: agentHeaders,
        body: JSON.stringify({
          commandId,
          title: `Try ${commandId}`,
          spaceId: spU.space.id,
          payload,
        }),
      });
      expect(pRes.status).toBe(201);
      const pJson = (await pRes.json()) as { proposal: { status: string }; autoApproved: boolean };
      expect(pJson.proposal.status).toBe("pending");
      expect(pJson.autoApproved).toBe(false);
    }
    const blockedModProp = await app.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        commandId: "modules.set",
        title: "Try modules.set",
        payload: { moduleId: "agents", globalMode: "enabled" },
      }),
    });
    expect(blockedModProp.status).toBe(422);

    // Wave 18A / 18.5 (Opus SF-2, SF-3, SF-4): 413 PAYLOAD_TOO_LARGE on oversized JSON & multibyte ICS, and never swallowed by optional-body routes!
    const hugeJson = JSON.stringify({ title: "x".repeat(2 * 1024 * 1024 + 512) });
    const hugeRes = await app.request("/api/items", {
      method: "POST",
      headers: humanHeaders,
      body: hugeJson,
    });
    expect(hugeRes.status).toBe(413);
    expect(((await hugeRes.json()) as { code?: string }).code).toBe("PAYLOAD_TOO_LARGE");

    // SF-2: a route whose fields are all optional must NOT swallow oversized or invalid JSON into {}
    const hugeUpdateRes = await app.request("/api/backups/offsite", {
      method: "PUT",
      headers: humanHeaders,
      body: hugeJson,
    });
    expect(hugeUpdateRes.status).toBe(413);
    const badJsonRes = await app.request("/api/backups/offsite", {
      method: "PUT",
      headers: humanHeaders,
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(400);

    // SF-4: 1 MiB ICS cap counts UTF-8 bytes, not JS UTF-16 code units!
    const hugeIcsRes = await app.request("/api/connectors/ics/sync", {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ icsText: "A".repeat(1_048_577) }),
    });
    expect(hugeIcsRes.status).toBe(413);
    // 600,000 × 3-byte UTF-8 chars = 1.8 MiB (> 1 MiB) despite .length < 1,048,576!
    const multibyteIcsRes = await app.request("/api/connectors/ics/sync", {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ icsText: "€".repeat(450_000) }),
    });
    expect(multibyteIcsRes.status).toBe(413);

    // SF-6: GET /api/proposals/:id returns exact proposal (404 when missing, redacted for agent)
    const directProp = core.createProposal({
      kind: "command",
      commandId: "items.create",
      title: "Direct Lookup Proposal",
      spaceId: spU.space.id,
      payload: { title: "Direct Lookup Item" },
    });
    const getPropRes = await app.request(`/api/proposals/${directProp.id}`, {
      headers: humanHeaders,
    });
    expect(getPropRes.status).toBe(200);
    expect(((await getPropRes.json()) as { proposal: { id: string } }).proposal.id).toBe(
      directProp.id,
    );
    expect(
      (
        await app.request("/api/proposals/00000000-0000-4000-8000-000000000000", {
          headers: humanHeaders,
        })
      ).status,
    ).toBe(404);

    // Opus v1.1.0 Re-Check Nit: literal `null` body on /reject returns 400 (never 500!)
    const nullRejectRes = await app.request(`/api/proposals/${directProp.id}/reject`, {
      method: "POST",
      headers: humanHeaders,
      body: "null",
    });
    expect(nullRejectRes.status).toBe(400);

    // Wave 19A: GET /api/pages?limit=&offset= returns exact total + hasMore, and /api/stream enforces 32-stream cap (429)!
    core.createPage({ spaceId: spU.space.id, title: "Paginated A", contentMd: "A" });
    core.createPage({ spaceId: spU.space.id, title: "Paginated B", contentMd: "B" });
    core.createPage({ spaceId: spU.space.id, title: "Paginated C", contentMd: "C" });
    const pgSlice1 = await app.request(
      `/api/pages?spaceId=${spU.space.id}&sort=title&limit=2&offset=0`,
      { headers: humanHeaders },
    );
    expect(pgSlice1.status).toBe(200);
    const pgSlice1Json = (await pgSlice1.json()) as {
      pages: Array<{ title: string }>;
      total: number;
      hasMore: boolean;
    };
    expect(pgSlice1Json.pages).toHaveLength(2);
    expect(pgSlice1Json.total).toBeGreaterThanOrEqual(3);
    expect(pgSlice1Json.hasMore).toBe(true);

    const pgSliceLast = await app.request(
      `/api/pages?spaceId=${spU.space.id}&sort=title&limit=2&offset=${pgSlice1Json.total - 1}`,
      { headers: humanHeaders },
    );
    const pgSliceLastJson = (await pgSliceLast.json()) as {
      pages: Array<{ title: string }>;
      hasMore: boolean;
    };
    expect(pgSliceLastJson.pages).toHaveLength(1);
    expect(pgSliceLastJson.hasMore).toBe(false);

    // /api/stream 32 concurrent stream cap -> 33rd returns 429 TOO_MANY_STREAMS, then closing releases slots!
    const streamShutdown = new AbortController();
    const sseCapToken = "sse-cap-test-token";
    const sseCapHeaders = { authorization: `Bearer ${sseCapToken}` };
    const cappedApp = createApp(core, {
      authToken: sseCapToken,
      shutdownSignal: streamShutdown.signal,
    });
    const streamReaders: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    try {
      for (let i = 0; i < 32; i += 1) {
        const sr = await cappedApp.request("/api/stream", { headers: sseCapHeaders });
        expect(sr.status).toBe(200);
        const reader = sr.body?.getReader();
        if (reader) {
          streamReaders.push(reader);
          await reader.read(); // ensure stream handler registered
        }
      }
      const overflowStream = await cappedApp.request("/api/stream", { headers: sseCapHeaders });
      expect(overflowStream.status).toBe(429);
      expect(((await overflowStream.json()) as { code?: string }).code).toBe("TOO_MANY_STREAMS");
    } finally {
      streamShutdown.abort();
      await Promise.all(streamReaders.map((r) => r.cancel().catch(() => {})));
    }

    const revPage = core.createPage({ spaceId: spU.space.id, title: "Rev Cap", contentMd: "v1" });
    core.updatePage(revPage.id, { contentMd: "v2" });
    core.updatePage(revPage.id, { contentMd: "v3" });
    const limRevRes = await app.request(`/api/pages/${revPage.id}/revisions?limit=2`, {
      headers: humanHeaders,
    });
    expect(limRevRes.status).toBe(200);
    const limRevJson = (await limRevRes.json()) as {
      revisions: Array<{ version: number; actorType: string; actorId: string }>;
    };
    expect(limRevJson.revisions).toHaveLength(2);
    expect(limRevJson.revisions[0]?.actorType).toBe("user");
    expect(
      (
        await app.request(`/api/pages/${revPage.id}/revisions?limit=999`, {
          headers: humanHeaders,
        })
      ).status,
    ).toBe(400);

    const hab = core.createHabit({ title: "Archived HTTP Habit" });
    core.updateHabit(hab.id, { archivedAt: new Date().toISOString() });
    const archHabRes = await app.request("/api/habits?archivedOnly=true", {
      headers: humanHeaders,
    });
    expect(archHabRes.status).toBe(200);
    const archHabJson = (await archHabRes.json()) as {
      habits: Array<{ habit: { id: string }; totalCompletions?: number }>;
    };
    expect(archHabJson.habits.some((h) => h.habit.id === hab.id)).toBe(true);
    expect(archHabJson.habits.find((h) => h.habit.id === hab.id)?.totalCompletions).toBe(0);

    // Wave 19B HTTP routes & agentToken security boundaries
    const recItem = core.createItem({
      spaceId: spU.space.id,
      title: "HTTP Recurring Item",
      scheduledFor: core.todayDateKey(),
      repeatRule: { frequency: "daily", interval: 2, from: "scheduled" },
    });
    const skipRes = await app.request(`/api/items/${recItem.id}/skip`, {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({ expectedVersion: recItem.version }),
    });
    expect(skipRes.status).toBe(200);
    const skipJson = (await skipRes.json()) as { item: { scheduledFor: string } };
    expect(skipJson.item.scheduledFor).not.toBe(core.todayDateKey());

    // Manual focus log: human succeeds, agent gets 403 (both REST and /api/commands/focus.log_manual)
    const manualFocusRes = await app.request("/api/focus/log", {
      method: "POST",
      headers: humanHeaders,
      body: JSON.stringify({
        spaceId: spU.space.id,
        actualMinutes: 35,
        label: "HTTP Manual Focus",
        note: "Deep work",
      }),
    });
    expect(manualFocusRes.status).toBe(201);
    const focusRangeRes = await app.request(
      `/api/focus?from=${core.todayDateKey()}&to=${core.todayDateKey()}&limit=10`,
      { headers: humanHeaders },
    );
    expect(focusRangeRes.status).toBe(200);
    const focusRangeJson = (await focusRangeRes.json()) as {
      sessions: Array<{ label: string; actualMinutes: number }>;
    };
    expect(focusRangeJson.sessions.some((s) => s.label === "HTTP Manual Focus")).toBe(true);

    expect(
      (
        await app.request("/api/focus/log", {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({ actualMinutes: 20 }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/commands/focus.log_manual", {
          method: "POST",
          headers: agentHeaders,
          body: JSON.stringify({ actualMinutes: 20 }),
        })
      ).status,
    ).toBe(403);

    // Agent CANNOT trigger wiki-link rename refactor via human-only PATCH /api/pages/:id,
    // and proposals with refactorWikiLinks stay pending for explicit human approval (never auto-approved).
    const pTarget = core.createPage({
      spaceId: spU.space.id,
      title: "Refactor Guard Target",
      contentMd: "body",
    });
    const pCiting = core.createPage({
      spaceId: spU.space.id,
      title: "Refactor Guard Citer",
      contentMd: "See [[Refactor Guard Target]]",
    });
    expect(
      (
        await app.request(`/api/pages/${pTarget.id}`, {
          method: "PATCH",
          headers: agentHeaders,
          body: JSON.stringify({ title: "Hijacked", refactorWikiLinks: true }),
        })
      ).status,
    ).toBe(403);
    const proposeRefactorRes = await app.request("/api/proposals", {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        commandId: "pages.update",
        title: "Propose refactor",
        payload: { id: pTarget.id, title: "Proposed Refactor Name", refactorWikiLinks: true },
      }),
    });
    expect(proposeRefactorRes.status).toBe(201);
    const proposeRefactorJson = (await proposeRefactorRes.json()) as {
      proposal: { id: string; status: string };
      autoApproved: boolean;
    };
    expect(proposeRefactorJson.autoApproved).toBe(false);
    expect(proposeRefactorJson.proposal.status).toBe("pending");
    core.rejectProposal(proposeRefactorJson.proposal.id, "Not needed");

    // Human PATCH /api/pages/:id with refactorWikiLinks returns refactor counts & batchId
    const humanRefRes = await app.request(`/api/pages/${pTarget.id}`, {
      method: "PATCH",
      headers: humanHeaders,
      body: JSON.stringify({ title: "Refactor Clean Target", refactorWikiLinks: true }),
    });
    expect(humanRefRes.status).toBe(200);
    const humanRefJson = (await humanRefRes.json()) as {
      page: { title: string };
      refactoredPages: number;
      batchId: string | null;
    };
    expect(humanRefJson.page.title).toBe("Refactor Clean Target");
    expect(humanRefJson.refactoredPages).toBe(1);
    expect(humanRefJson.batchId).toBeTruthy();
    expect(core.getPage(pCiting.id)?.contentMd).toBe("See [[Refactor Clean Target]]");

    // Wave 19C: GET /api/mirror/config blocked for agentToken (403!), human gets persisted dir, dryRun never mutates it!
    expect((await app.request("/api/mirror/config", { headers: agentHeaders })).status).toBe(403);
    const mirrorCfgBefore = await app.request("/api/mirror/config", { headers: humanHeaders });
    expect(mirrorCfgBefore.status).toBe(200);
    expect(((await mirrorCfgBefore.json()) as { dir: string | null }).dir).toBeNull();

    const tmpMirrorDir = mkdtempSync(join(tmpdir(), "b4work-http-mirror-"));
    try {
      const dryExpRes = await app.request("/api/mirror/export", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ dir: tmpMirrorDir, dryRun: true }),
      });
      expect(dryExpRes.status).toBe(200);
      // Dry-run MUST NOT persist vault_mirror_dir!
      const cfgAfterDry = await app.request("/api/mirror/config", { headers: humanHeaders });
      expect(((await cfgAfterDry.json()) as { dir: string | null }).dir).toBeNull();

      const realExpRes = await app.request("/api/mirror/export", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ dir: tmpMirrorDir }),
      });
      expect(realExpRes.status).toBe(200);
      const cfgAfterReal = await app.request("/api/mirror/config", { headers: humanHeaders });
      expect(((await cfgAfterReal.json()) as { dir: string | null }).dir).toBeTruthy();

      // Drop a new Markdown page in Pages/ and import with importNewPages: true over HTTP!
      mkdirSync(join(tmpMirrorDir, "Pages"), { recursive: true });
      writeFileSync(
        join(tmpMirrorDir, "Pages", "http-new-page.md"),
        "# HTTP Imported Note\n\nFresh from Obsidian.\n",
        "utf8",
      );
      const impNewRes = await app.request("/api/mirror/import", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({ dir: tmpMirrorDir, importNewPages: true }),
      });
      expect(impNewRes.status).toBe(200);
      const impNewJson = (await impNewRes.json()) as { result: { pagesCreated?: number } };
      expect(impNewJson.result.pagesCreated).toBe(1);
      expect(core.listPages().some((p) => p.title === "HTTP Imported Note")).toBe(true);
    } finally {
      rmSync(tmpMirrorDir, { recursive: true, force: true });
    }
  });

  it("enforces zero runtime @b4work/contracts root imports in apps/web/src (keeps Zod out of browser bundle)", () => {
    const webSrcDir = resolve(process.cwd(), "apps/web/src");
    const violations: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__tests__") continue;
          walk(full);
        } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
          const text = readFileSync(full, "utf8");
          if (/import\s+(?!type\b)[^;]*from\s+["']@b4work\/contracts["']/.test(text)) {
            violations.push(full);
          }
        }
      }
    };
    walk(webSrcDir);
    expect(violations).toEqual([]);
  });

  it("exposes human-only off-site backup copy routes (config, cloud detection, sync, auto-copy, folder picker) and blocks scoped agentToken with 403", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "b4work-offsite-http-")));
    const dbDir = join(dir, "db");
    const fakeHome = join(dir, "home");
    const gdriveRoot = join(fakeHome, "Library", "CloudStorage", "GoogleDrive-test", "My Drive");
    const offsiteDir = join(gdriveRoot, "B4Work Backups");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(gdriveRoot, { recursive: true });

    const fileCore = new B4WorkCore(join(dbDir, "state.sqlite"));
    const offsiteAgentToken = "agent-test-token-offsite-1234";
    const offsiteAgentHeaders = () => ({
      Authorization: `Bearer ${offsiteAgentToken}`,
      "Content-Type": "application/json",
    });
    let pickResult: string | null = offsiteDir;
    try {
      const fileApp = createApp(fileCore, {
        authToken: TEST_TOKEN,
        agentToken: offsiteAgentToken,
        backupHomeDir: fakeHome,
        backupPlatform: "darwin",
        pickBackupFolder: async () => pickResult,
      });

      // Scoped agentToken MUST receive 403 on all off-site backup endpoints!
      for (const [method, path, body] of [
        ["GET", "/api/backups/offsite", undefined],
        ["PUT", "/api/backups/offsite", JSON.stringify({ dir: offsiteDir })],
        ["POST", "/api/backups/offsite/sync", "{}"],
        ["POST", "/api/backups/offsite/pick-folder", "{}"],
        ["POST", "/api/backups/browse", JSON.stringify({ dir: offsiteDir })],
      ] as const) {
        const res = await fileApp.request(path, {
          method,
          headers: offsiteAgentHeaders(),
          ...(body !== undefined ? { body } : {}),
        });
        expect(res.status).toBe(403);
      }

      // Human GET detects Google Drive destination
      const getRes = await fileApp.request("/api/backups/offsite", { headers: authHeaders() });
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        offsite: {
          config: { dir: string | null; autoCopy: boolean };
          destinations: Array<{ kind: string; path: string }>;
          canPickFolder: boolean;
        };
      };
      expect(getJson.offsite.config.dir).toBeNull();
      expect(getJson.offsite.canPickFolder).toBe(true);
      expect(getJson.offsite.destinations[0]?.kind).toBe("google_drive");

      // Folder picker returns chosen safe path (and handles user cancel cleanly)
      const pickRes = await fileApp.request("/api/backups/offsite/pick-folder", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(pickRes.status).toBe(200);
      expect(await pickRes.json()).toEqual({ canceled: false, dir: offsiteDir });

      pickResult = null;
      const cancelRes = await fileApp.request("/api/backups/offsite/pick-folder", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(cancelRes.status).toBe(200);
      expect(await cancelRes.json()).toEqual({ canceled: true, dir: null });

      // With noDialogs enabled (e.g. B4WORK_NO_DIALOGS=1 in test copies), canPickFolder is false
      // and pick-folder fails cleanly without spawning macOS osascript (#34)
      const quietApp = createApp(fileCore, {
        authToken: TEST_TOKEN,
        backupHomeDir: fakeHome,
        backupPlatform: "darwin",
        noDialogs: true,
      });
      const quietStatusRes = await quietApp.request("/api/backups/offsite", {
        headers: authHeaders(),
      });
      expect(quietStatusRes.status).toBe(200);
      const quietStatus = (await quietStatusRes.json()) as { offsite: { canPickFolder: boolean } };
      expect(quietStatus.offsite.canPickFolder).toBe(false);
      const quietPickRes = await quietApp.request("/api/backups/offsite/pick-folder", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(quietPickRes.status).toBe(422);
      expect(await quietPickRes.json()).toMatchObject({
        code: "VALIDATION",
        error: expect.stringMatching(/Enter the path directly/),
      });

      // Save + sync copies backup created via POST /api/backups, and subsequent POST /api/backups auto-copies
      const create1 = await fileApp.request("/api/backups", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(create1.status).toBe(201);

      const syncRes = await fileApp.request("/api/backups/offsite/sync", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ dir: offsiteDir, autoCopy: true }),
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as {
        result: { copied: string[]; failed: unknown[] };
        offsite: { syncedCount: number; totalLocalCount: number };
      };
      expect(syncJson.result.copied.length).toBe(1);
      expect(syncJson.result.failed).toEqual([]);
      expect(syncJson.offsite.syncedCount).toBe(1);

      const create2 = await fileApp.request("/api/backups", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(create2.status).toBe(201);
      const create2Json = (await create2.json()) as {
        backup: { filename: string };
        offsiteSync: { copied: string[] } | null;
      };
      expect(create2Json.offsiteSync?.copied).toContain(create2Json.backup.filename);

      // Trying to switch to an unusable path (file, relative path, missing parent) fails
      // WITHOUT overwriting the working folder!
      const badFile = join(dir, "plain-file.txt");
      writeFileSync(badFile, "not a dir", "utf8");
      for (const badDir of [badFile, "relative-copies", join(dir, "missing-disk", "copies")]) {
        const badSync = await fileApp.request("/api/backups/offsite/sync", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ dir: badDir }),
        });
        expect(badSync.status).toBe(422);
        expect(fileCore.getBackupOffsiteConfig().dir).toBe(offsiteDir);
        expect(fileCore.getBackupOffsiteConfig().lastError).toBeNull();
      }
      expect(existsSync(join(dir, "missing-disk"))).toBe(false);

      // Updating computerName via PUT works and rejects unsafe names with 422
      const renameRes = await fileApp.request("/api/backups/offsite", {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({ computerName: "Alex's laptop" }),
      });
      expect(renameRes.status).toBe(200);
      expect(fileCore.getBackupOffsiteConfig().computerName).toBe("Alex's laptop");

      const badRenameRes = await fileApp.request("/api/backups/offsite", {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({ computerName: "../escape" }),
      });
      expect(badRenameRes.status).toBe(422);
      expect(fileCore.getBackupOffsiteConfig().computerName).toBe("Alex's laptop");

      // Switching to a new folder that exists & is writable but fails to copy snapshots
      // (e.g. a non-file/directory collides with a backup filename) MUST return 422
      // and keep the existing working folder untouched!
      const failingTargetDir = join(dir, "failing-target");
      mkdirSync(join(failingTargetDir, "Alex's laptop", create2Json.backup.filename), {
        recursive: true,
      });
      const partialFailSync = await fileApp.request("/api/backups/offsite/sync", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ dir: failingTargetDir }),
      });
      expect(partialFailSync.status).toBe(422);
      expect(fileCore.getBackupOffsiteConfig().dir).toBe(offsiteDir);
      expect(fileCore.getBackupOffsiteConfig().lastError).toBeNull();

      // Missing folder after sync fails without recreating it, and bootstrap hides problem from agents
      rmSync(offsiteDir, { recursive: true, force: true });
      const missingSync = await fileApp.request("/api/backups/offsite/sync", {
        method: "POST",
        headers: authHeaders(),
        body: "{}",
      });
      expect(missingSync.status).toBe(422);
      expect(existsSync(offsiteDir)).toBe(false);
      expect(fileCore.getBackupOffsiteConfig().dir).toBe(offsiteDir);
      expect(fileCore.getBackupOffsiteConfig().lastError).toMatch(/gone/i);

      // Backdate firstErrorAt > 24h to verify human bootstrap surfaces it while agent bootstrap hides it
      const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000).toISOString();
      fileCore.conn.db
        .prepare("UPDATE app_state SET value_json = ? WHERE key = 'backup_offsite_config'")
        .run(
          JSON.stringify({
            ...fileCore.getBackupOffsiteConfig(),
            firstErrorAt: twoDaysAgo,
          }),
        );
      const humanBoot = (await (
        await fileApp.request("/api/bootstrap", { headers: authHeaders() })
      ).json()) as { backupCopyProblem: { since: string | null; message: string } | null };
      expect(humanBoot.backupCopyProblem?.message).toMatch(/gone/i);

      const agentBoot = (await (
        await fileApp.request("/api/bootstrap", { headers: offsiteAgentHeaders() })
      ).json()) as { backupCopyProblem: unknown };
      expect(agentBoot.backupCopyProblem).toBeNull();

      // Disconnect clears saved dir cleanly
      const clearRes = await fileApp.request("/api/backups/offsite", {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({ dir: null }),
      });
      expect(clearRes.status).toBe(200);
      const clearJson = (await clearRes.json()) as { offsite: { config: { dir: string | null } } };
      expect(clearJson.offsite.config.dir).toBeNull();
    } finally {
      fileCore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Issues #106 & #186 HTTP: GET /api/export emits lean compact JSON, /api/import/* accepts >3 MiB B4Work JSON while keeping 2 MiB limits on third-party imports and normal routes", async () => {
    const expCore = new B4WorkCore(":memory:");
    try {
      const expApp = createApp(expCore, { authToken: TEST_TOKEN });
      const sp = expCore.createSpace({ name: "LargeExport", template: "project" });
      expCore.createPage({
        spaceId: sp.space.id,
        title: "Huge Doc",
        contentMd: "M".repeat(3_200_000),
      });

      const expRes = await expApp.request("/api/export?format=json", { headers: authHeaders() });
      expect(expRes.status).toBe(200);
      const expText = await expRes.text();
      expect(expText.includes("\n  ")).toBe(false); // compact JSON
      const expObj = JSON.parse(expText) as Record<string, unknown>;
      expect(expObj.events).toBeUndefined();
      expect(expObj.pageRevisions).toBeUndefined();
      expect(Array.isArray(expObj.modules)).toBe(true);
      expect(
        (expObj.spaces as Array<Record<string, unknown>>).every((s) => !("modules" in s)),
      ).toBe(true);

      // Import the >3 MiB B4Work JSON export into a fresh server over HTTP
      const impCore = new B4WorkCore(":memory:");
      try {
        const impApp = createApp(impCore, { authToken: TEST_TOKEN });
        const prevRes = await impApp.request("/api/import/preview", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ format: "auto", content: expText }),
        });
        expect(prevRes.status).toBe(200);
        const prevJson = (await prevRes.json()) as {
          preview: { detectedFormat: string; counts: { pages: number } };
        };
        expect(prevJson.preview.detectedFormat).toBe("b4work_json");
        expect(prevJson.preview.counts.pages).toBe(1);

        const commitRes = await impApp.request("/api/import/commit", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ format: "auto", content: expText }),
        });
        expect(commitRes.status).toBe(201);
        expect(impCore.listPages()[0]?.contentMd.length).toBe(3_200_000);

        // Third-party CSV > 2 MiB is still rejected on /api/import/preview
        const bigCsv = `Title,Description\nRow,${"z".repeat(2 * 1024 * 1024 + 1024)}\n`;
        const bigCsvRes = await impApp.request("/api/import/preview", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ format: "auto", content: bigCsv }),
        });
        expect(bigCsvRes.status).toBe(422);

        // Normal non-import routes still keep the 2 MiB cap (413)
        const bigNormalRes = await impApp.request("/api/items", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({
            title: "Too big",
            description: "x".repeat(2 * 1024 * 1024 + 512),
          }),
        });
        expect(bigNormalRes.status).toBe(413);
      } finally {
        impCore.close();
      }
    } finally {
      expCore.close();
    }
  });
});
