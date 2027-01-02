import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { B4WorkCore } from "@b4work/core";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CreateAppOptions, createApp } from "../app.ts";
import {
  isAllowedOrigin,
  loadOrCreateAgentToken,
  loadOrCreateCalendarToken,
  loadOrCreateDaemonToken,
  rotateCalendarToken,
} from "../security.ts";

const HUMAN_TOKEN = "wave23-human-token-0123456789abcdef";
const AGENT_TOKEN = "wave23-agent-token-0123456789abcdef";
const HOST = "127.0.0.1:4310"; // Header value only: these requests are dispatched in-process
const SECRET_REPO = "/Users/secret/private-wave23-repo";
const HUMAN = { actor: { type: "user" as const, id: "local" } };
const mcpEntryPath = resolve(dirname(fileURLToPath(import.meta.url)), "../mcp-entry.ts");

function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    host: HOST,
    "content-type": "application/json",
    ...extra,
  };
}

const human = (extra?: Record<string, string>) => bearer(HUMAN_TOKEN, extra);
const agent = (extra?: Record<string, string>) => bearer(AGENT_TOKEN, extra);

async function listen(app: ReturnType<typeof createApp>) {
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  if (!server.listening) await new Promise<void>((res) => server.once("listening", res));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

describe("Wave 23 (v1.6.0) server security", () => {
  let core: B4WorkCore;
  let shutdown: AbortController;

  const makeApp = (extra: Partial<CreateAppOptions> = {}) =>
    createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      shutdownSignal: shutdown.signal,
      ...extra,
    });

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    shutdown = new AbortController();
  });

  afterEach(() => {
    shutdown.abort();
    core.close();
  });

  it("accepts only the daemon's own, configured, and dev Vite origins, never other localhost ports", async () => {
    const app = makeApp({ allowedOrigins: ["https://bh.example.com"] });
    const probe = (target: typeof app, origin: string, host = HOST) =>
      target.request("/api/health", { headers: human({ origin, host }) });

    const own = await probe(app, "http://127.0.0.1:4310");
    expect(own.status).toBe(200);
    expect(own.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:4310");
    expect((await probe(app, "http://localhost:4310", "localhost:4310")).status).toBe(200);
    expect((await probe(app, "https://bh.example.com")).status).toBe(200);

    for (const origin of [
      "http://localhost:3000",
      "http://127.0.0.1:9999",
      "http://127.0.0.1",
      "http://[::1]:8080",
      "https://localhost:5173",
      "null",
    ]) {
      const res = await probe(app, origin);
      expect(res.status, origin).toBe(403);
      expect(res.headers.get("access-control-allow-origin"), origin).toBeNull();
    }
    const preflight = await app.request("/api/items/1", {
      method: "OPTIONS",
      headers: { host: HOST, origin: "http://localhost:3000" },
    });
    expect(preflight.status).toBe(403);

    // Vite dev origin: loopback-only daemons by default, never for network binds or when opted out
    expect((await probe(app, "http://localhost:5173")).status).toBe(200);
    for (const strict of [
      makeApp({ allowDevViteOrigin: false }),
      makeApp({ allowAutoCookie: false }),
    ]) {
      expect((await probe(strict, "http://localhost:5173")).status).toBe(403);
    }

    // Custom Vite dev port (e.g. a second worktree running on 5174) trusts ONLY that port (#33)
    const secondWorktree = makeApp({ allowDevViteOrigin: true, devVitePort: 5174 });
    expect((await probe(secondWorktree, "http://localhost:5174")).status).toBe(200);
    expect((await probe(secondWorktree, "http://127.0.0.1:5174")).status).toBe(200);
    expect((await probe(secondWorktree, "http://localhost:5173")).status).toBe(403);
    expect((await probe(secondWorktree, "http://localhost:5175")).status).toBe(403);

    // A LAN/proxied daemon accepts its own origin (default ports normalize), not its neighbours'
    expect(isAllowedOrigin("http://192.168.1.5:4310", { hostHeader: "192.168.1.5:4310" })).toBe(
      true,
    );
    expect(isAllowedOrigin("https://bh.lan", { hostHeader: "bh.lan:443" })).toBe(true);
    expect(isAllowedOrigin("http://192.168.1.5:3000", { hostHeader: "192.168.1.5:4310" })).toBe(
      false,
    );
    expect(isAllowedOrigin("http://localhost:4310")).toBe(false);
  });

  it("prefixes newly generated daemon, agent, and calendar tokens with b4w_ while keeping existing unprefixed tokens working (#26)", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-token-prefix-"));
    try {
      const dbPath = join(dir, "state.sqlite");
      const daemon = loadOrCreateDaemonToken(dbPath);
      const agent = loadOrCreateAgentToken(dbPath);
      const calendar = loadOrCreateCalendarToken(dbPath);
      expect(daemon.token).toMatch(/^b4w_[0-9a-f]{64}$/);
      expect(agent.token).toMatch(/^b4w_[0-9a-f]{64}$/);
      expect(calendar.token).toMatch(/^b4w_[0-9a-f]{64}$/);
      expect(rotateCalendarToken(dbPath).token).toMatch(/^b4w_[0-9a-f]{64}$/);

      // Existing 64-hex token files on disk keep working without forcing regeneration
      const legacyDb = join(dir, "legacy", "state.sqlite");
      mkdirSync(join(dir, "legacy"), { recursive: true });
      const legacyHex = "0123456789abcdef".repeat(4);
      writeFileSync(join(dir, "legacy", "daemon.token"), `${legacyHex}\n`, { mode: 0o600 });
      expect(loadOrCreateDaemonToken(legacyDb).token).toBe(legacyHex);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("issues an opaque session cookie instead of the daemon token and refuses it on cross-origin requests", async () => {
    const dist = mkdtempSync(join(tmpdir(), "b4work-wave23-dist-"));
    try {
      writeFileSync(join(dist, "index.html"), "<!doctype html><title>B4Work</title>");
      const app = makeApp({ webDistDir: dist });

      const page = await app.request("/", { headers: { host: HOST } });
      const setCookie = page.headers.get("set-cookie") ?? "";
      expect(setCookie).toMatch(/HttpOnly/);
      expect(setCookie).toMatch(/SameSite=Strict/);
      expect(setCookie).not.toContain(HUMAN_TOKEN);
      const cookie = setCookie.split(";")[0] ?? "";
      const session = cookie.slice("b4work_token=".length);
      expect(session).toMatch(/^[0-9a-f]{64}$/);

      const login = await app.request("/api/auth/session", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ token: HUMAN_TOKEN }),
      });
      expect(login.status).toBe(200);
      expect(login.headers.get("set-cookie")).not.toContain(HUMAN_TOKEN);

      const withCookie = (extra: Record<string, string> = {}, path = "/api/trash") =>
        app.request(path, { headers: { host: HOST, cookie, ...extra } });

      // Human principal (`/api/trash` is agent-blocked) for same-origin, user-initiated & non-browser requests
      expect((await withCookie()).status).toBe(200);
      expect((await withCookie({ "sec-fetch-site": "same-origin" })).status).toBe(200);
      expect((await withCookie({ "sec-fetch-site": "none" })).status).toBe(200);

      // Cookies ignore ports: another localhost port arrives as same-site and must be refused
      for (const site of ["same-site", "cross-site", "Same-Site"]) {
        const res = await withCookie({ "sec-fetch-site": site });
        expect(res.status, site).toBe(403);
        expect(((await res.json()) as { code: string }).code).toBe("FORBIDDEN");
        expect((await withCookie({ "sec-fetch-site": site }, "/api/stream")).status).toBe(403);
      }
      // Browsers without fetch metadata: fall back to Origin (the dev origin may only use Bearer)
      const devOrigin = { origin: "http://localhost:5173" };
      expect((await withCookie(devOrigin)).status).toBe(403);
      expect((await withCookie({ ...devOrigin, "sec-fetch-site": "same-origin" })).status).toBe(
        200,
      );
      // Bearer callers are explicit, not ambient
      expect(
        (await app.request("/api/trash", { headers: human({ "sec-fetch-site": "same-site" }) }))
          .status,
      ).toBe(200);

      // The session is cookie-only, and dies with the process that issued it; /api/stream also refuses ?token=
      expect((await app.request("/api/health", { headers: bearer(session) })).status).toBe(401);
      expect(
        (await app.request(`/api/stream?token=${session}`, { headers: { host: HOST } })).status,
      ).toBe(401);
      expect(
        (await app.request(`/api/stream?token=${HUMAN_TOKEN}`, { headers: { host: HOST } })).status,
      ).toBe(401);
      const restarted = makeApp({ webDistDir: dist });
      expect(
        (await restarted.request("/api/trash", { headers: { host: HOST, cookie } })).status,
      ).toBe(401);

      // Cookies issued by <= v1.5 still authenticate; malformed ones are a clean 401
      const legacy = await withCookie({ cookie: `b4work_token=${HUMAN_TOKEN}` });
      expect(legacy.status).toBe(200);
      expect((await withCookie({ cookie: "b4work_token=%ZZ" })).status).toBe(401);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  it("refuses agent SSE streams and caps human SSE streams at 32", async () => {
    const app = makeApp();
    const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
    const open = async (headers: Record<string, string>) => {
      const res = await app.request("/api/stream", { headers });
      const reader = res.status === 200 ? res.body?.getReader() : undefined;
      if (reader) {
        readers.push(reader);
        await reader.read();
      }
      return { status: res.status, reader };
    };
    try {
      expect((await open(agent())).status).toBe(403);

      const humanStreams = [];
      for (let i = 0; i < 32; i += 1) humanStreams.push(await open(human()));
      expect(humanStreams.every((s) => s.status === 200)).toBe(true);
      expect((await open(human())).status).toBe(429);

      // Closing a stream releases its slot
      await humanStreams[0]?.reader?.cancel();
      expect((await open(human())).status).toBe(200);
      expect((await open(human())).status).toBe(429);
    } finally {
      shutdown.abort();
      await Promise.all(readers.map((r) => r.cancel().catch(() => {})));
    }
  });

  it("blocks agentToken from handoff, Space deletion, welcome-back, and human batches", async () => {
    const app = makeApp();
    const { space } = core.createSpace({ name: "Guarded", template: "project" });
    const item = core.createItem({ spaceId: space.id, title: "Guarded item" });

    for (const [method, path, body] of [
      ["POST", `/api/items/${item.id}/handoff`, { instructions: "x" }],
      ["POST", `/api//items/${item.id}/handoff/`, { instructions: "x" }],
      ["POST", "/api/commands/items.handoff_to_agent", { itemId: item.id, instructions: "x" }],
      ["POST", "/api/commands/items%2Ehandoff_to_agent", { itemId: item.id, instructions: "x" }],
      ["DELETE", `/api/spaces/${space.id}`, undefined],
      ["DELETE", `/api/spaces/${space.id}/`, undefined],
      ["POST", "/api/commands/spaces.delete", { id: space.id }],
      ["POST", "/api/today/welcome-back", { mode: "later" }],
      ["POST", "/api/commands/today.welcome_back_clear", { mode: "later" }],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: agent(),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(core.getSpace(space.id)).not.toBeNull();
    expect(core.getItem(item.id)?.waitingOn).toBeNull();

    // A human's batch is closed to agents on every write path; the agent's own batch is not
    core.updateItem(item.id, { priority: "high" }, { ...HUMAN, batchId: "human-batch" });
    const patchTitle = (title: string, batchId: string) =>
      app.request("/api/commands/items.update", {
        method: "POST",
        headers: agent({ "x-b4work-batch-id": batchId }),
        body: JSON.stringify({ id: item.id, title }),
      });
    expect((await patchTitle("Smuggled", "human-batch")).status).toBe(403);
    expect((await patchTitle("Smuggled", "  human-batch ")).status).toBe(403);
    const viaCommand = await app.request("/api/commands/items.add_comment", {
      method: "POST",
      headers: agent({ "x-b4work-batch-id": "human-batch" }),
      body: JSON.stringify({ itemId: item.id, body: "smuggled" }),
    });
    expect(viaCommand.status).toBe(403);
    expect(core.getItem(item.id)?.title).toBe("Guarded item");
    expect(core.listItemComments(item.id)).toHaveLength(0);
    expect((await patchTitle("Step 1", "agent-batch")).status).toBe(200);
    expect((await patchTitle("Step 2", "agent-batch")).status).toBe(200);

    // The human keeps every one of these abilities
    const handoff = await app.request(`/api/items/${item.id}/handoff`, {
      method: "POST",
      headers: human(),
      body: JSON.stringify({ instructions: "Ship it with tests" }),
    });
    expect(handoff.status).toBe(200);
    const handed = (await handoff.json()) as {
      item: { waitingOn: string };
      comment: { kind: string; body: string };
      batchId: string;
    };
    expect(handed.item.waitingOn).toBe("agent");
    expect(handed.comment).toMatchObject({ kind: "handoff", body: "Ship it with tests" });
    expect(core.hasHumanEventsInBatch(handed.batchId)).toBe(true);
    expect(
      (await app.request(`/api/spaces/${space.id}`, { method: "DELETE", headers: human() })).status,
    ).toBe(200);
  });

  it("lets agentToken claim work via agents.start_work with 409 on blockers and foreign claims", async () => {
    const app = makeApp();
    const { space, statuses } = core.createSpace({ name: "Loop", template: "project" });
    core.updateSpace(space.id, {
      settings: { ...space.settings, agentInstructions: "Run pnpm test first." },
    });
    const blocker = core.createItem({ spaceId: space.id, title: "Blocker" });
    const item = core.createItem({
      spaceId: space.id,
      title: "Claim me",
      blockedByIds: [blocker.id],
    });
    // Direct REST shortcut is closed to agentToken; agents use POST /api/commands/agents.start_work
    expect(
      (
        await app.request(`/api/items/${item.id}/start-work`, {
          method: "POST",
          headers: agent(),
          body: JSON.stringify({ agentRef: "claude/a" }),
        })
      ).status,
    ).toBe(403);

    const start = (body: Record<string, unknown>, headers = agent()) =>
      app.request("/api/commands/agents.start_work", {
        method: "POST",
        headers,
        body: JSON.stringify({ itemId: item.id, ...body }),
      });

    const blocked = await start({ agentRef: "claude/a" });
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { details: unknown }).details).toEqual({
      openBlockers: [{ id: blocker.id, title: "Blocker" }],
    });
    expect(core.getItem(item.id)?.waitingOn).toBeNull();

    core.updateItem(blocker.id, { completedAt: new Date().toISOString() });
    // A spoofed actor header cannot turn the claim into a human action
    const claimed = await start(
      { agentRef: "claude/a", note: "Plan: do it" },
      agent({ "x-b4work-actor-type": "user", "x-b4work-actor-id": "claude" }),
    );
    expect(claimed.status).toBe(200);
    const { result } = (await claimed.json()) as {
      result: {
        item: { agentRef: string; statusId: string; waitingOn: string };
        comment: { kind: string };
        batchId: string;
        statusChanged: boolean;
        spaceInstructions: string;
        openBlockers: unknown[];
      };
    };
    expect(result.item).toMatchObject({
      agentRef: "claude/a",
      waitingOn: "agent",
      statusId: statuses.find((s) => s.group === "in_progress")?.id,
    });
    expect(result.comment.kind).toBe("handoff");
    expect(result.statusChanged).toBe(true);
    expect(result.spaceInstructions).toBe("Run pnpm test first.");
    expect(result.openBlockers).toEqual([]);
    expect(core.hasHumanEventsInBatch(result.batchId)).toBe(false);

    expect((await start({ agentRef: "codex/b" })).status).toBe(409);
    expect((await start({ agentRef: "codex/b", takeover: true })).status).toBe(200);
    expect(core.getItem(item.id)?.agentRef).toBe("codex/b");
  });

  it("serves structured search, Space overview, Smart View items, linkedPages, and MCP counts", async () => {
    const app = makeApp();
    const { space } = core.createSpace({
      name: "Atlas",
      template: "project",
      repoPath: SECRET_REPO,
    });
    const label = core.createLabel({ spaceId: space.id, name: "bug", color: "#ef4444" });
    const hit = core.createItem({
      spaceId: space.id,
      title: "Auth race",
      priority: "high",
      waitingOn: "other",
      labelIds: [label.id],
    });
    const done = core.createItem({ spaceId: space.id, title: "Auth cleanup" });
    core.updateItem(done.id, { completedAt: new Date().toISOString() });
    const personal = core.createItem({ title: "Auth personal" });
    const spec = core.createPage({
      spaceId: space.id,
      title: "Auth spec",
      contentMd: "auth",
      linkedItemId: hit.id,
    });
    const get = (path: string, headers = agent()) => app.request(path, { headers });
    const ids = async (path: string) => {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      return ((await res.json()) as { results: Array<{ id: string }> }).results.map((r) => r.id);
    };

    // Structured search
    expect(
      await ids(
        `/api/search?q=auth&spaceId=${space.id}&status=open&priority=high&waitingOn=other&labelId=${label.id}&entityType=item`,
      ),
    ).toEqual([hit.id]);
    expect(await ids(`/api/search?spaceId=${space.id}&status=done`)).toEqual([done.id]);
    expect(await ids(`/api/search?q=auth&spaceId=${personal.spaceId}`)).toEqual([personal.id]);
    expect(await ids("/api/search?q=auth&entityType=page")).toEqual([spec.id]);
    expect(await ids("/api/search?q=auth&limit=1")).toHaveLength(1);
    expect((await get("/api/search?q=auth&priority=bogus")).status).toBe(400);
    expect((await get("/api/search?q=auth&spaceId=")).status).toBe(422);

    // Space overview: by slug or ID, host path never exposed (even to the human UI)
    for (const headers of [agent(), human()]) {
      const res = await get(`/api/spaces/${space.slug}/overview?date=2026-12-22`, headers);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(SECRET_REPO);
      const { overview } = JSON.parse(text);
      expect(overview.dateKey).toBe("2026-12-22");
      expect(overview.hasRepo).toBe(true);
      expect(overview.space.repoPath).toBeNull();
      expect(overview.open).toMatchObject({ total: 1, withOthers: 1 });
    }
    expect((await get(`/api/spaces/${space.id}/overview`)).status).toBe(200);
    expect((await get("/api/spaces/nope/overview")).status).toBe(404);
    expect((await get(`/api/spaces/${space.id}/overview?date=yesterday`)).status).toBe(400);

    // Smart View execution (built-in lens and saved view), paginated
    const lens = await get("/api/smart-views/builtin%3Ahigh_priority/items?date=2026-12-22");
    expect(lens.status).toBe(200);
    expect(await lens.json()).toMatchObject({
      viewId: "builtin:high_priority",
      builtin: true,
      items: [{ id: hit.id }],
      total: 1,
      hasMore: false,
    });
    const saved = core.createSmartView({
      name: "All Atlas",
      filter: {
        spaceId: space.id,
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: true,
      },
    });
    const paged = await get(`/api/smart-views/${saved.id}/items?limit=1&offset=0`);
    expect(await paged.json()).toMatchObject({ name: "All Atlas", total: 2, hasMore: true });
    expect((await get("/api/smart-views/nope/items")).status).toBe(404);
    expect((await get(`/api/smart-views/${saved.id}/items?limit=0`)).status).toBe(400);

    // linkedPages on item detail, gated by the Pages module
    const linked = async () =>
      ((await (await get(`/api/items/${hit.id}`)).json()) as { linkedPages: unknown[] })
        .linkedPages;
    expect(await linked()).toMatchObject([{ id: spec.id, title: "Auth spec", kind: "doc" }]);
    core.setModuleConfig("pages", { globalMode: "disabled" });
    expect(await linked()).toEqual([]);
  });
});

describe("Wave 23 (v1.6.0) mcp-entry daemon discovery", () => {
  let dir: string;
  let dbPath: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-wave23-entry-"));
    dbPath = join(dir, "state.sqlite");
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Every case below resolves before the default port, so a real local daemon is never probed. */
  function entryEnv(extra: Record<string, string>): Record<string, string> {
    const inherited = Object.entries(process.env).filter(
      ([key, value]) => value !== undefined && !key.startsWith("B4WORK_"),
    ) as Array<[string, string]>;
    return { ...Object.fromEntries(inherited), B4WORK_DB_PATH: dbPath, ...extra };
  }

  async function connectEntry(env: Record<string, string>) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpEntryPath],
      env: entryEnv(env),
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const client = new Client({ name: "wave23-entry", version: "1.6.0" });
    await client.connect(transport);
    return { client, stderr: () => stderr };
  }

  function runEntry(env: Record<string, string>) {
    return new Promise<{ code: number | null; stderr: string }>((res) => {
      const child = spawn(process.execPath, [mcpEntryPath], {
        env: entryEnv(env),
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("close", (code) => res({ code, stderr }));
    });
  }

  it("finds the daemon that owns the DB through <db>.pid on a non-default port", async () => {
    const daemon = await listen(
      createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN }),
    );
    try {
      core.createItem({ title: "Only in the daemon" });
      writeFileSync(
        `${dbPath}.pid`,
        JSON.stringify({ pid: process.pid, host: "0.0.0.0", port: daemon.port }),
      );
      const { client, stderr } = await connectEntry({ B4WORK_AGENT_TOKEN: AGENT_TOKEN });
      try {
        const res = await client.callTool({ name: "b4work_list_items", arguments: {} });
        expect(JSON.stringify(res.content)).toContain("Only in the daemon");
        expect(stderr()).toContain(`connected to live daemon at http://127.0.0.1:${daemon.port}`);
      } finally {
        await client.close();
      }
      expect(existsSync(dbPath)).toBe(false);
    } finally {
      await daemon.close();
    }
  });

  it("exits non-zero on a token mismatch instead of falling back to SQLite", async () => {
    const daemon = await listen(
      createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN }),
    );
    try {
      writeFileSync(
        `${dbPath}.pid`,
        JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: daemon.port }),
      );
      const wrongToken = { B4WORK_AGENT_TOKEN: "some-other-agent-token-000000" };
      for (const env of [wrongToken, { ...wrongToken, B4WORK_URL: daemon.baseUrl }]) {
        const { code, stderr } = await runEntry(env);
        expect(code).toBe(1);
        expect(stderr).toContain("token mismatch");
        expect(stderr).not.toContain("some-other-agent-token");
        expect(existsSync(dbPath)).toBe(false);
      }
    } finally {
      await daemon.close();
    }
  });

  it("refuses creating a stray DB when explicit B4WORK_URL is unreachable, and uses direct SQLite when DB already exists and no daemon answers", async () => {
    const closed = await listen(createApp(core, { authToken: HUMAN_TOKEN }));
    await closed.close();

    // Missing DB + unreachable explicit B4WORK_URL -> fails closed (no stray empty DB!)
    const missingRes = await runEntry({ B4WORK_URL: closed.baseUrl });
    expect(missingRes.code).toBe(1);
    expect(missingRes.stderr).toContain("does not exist");
    expect(existsSync(dbPath)).toBe(false);

    // Pre-existing DB + no live PID + unreachable URL -> clean offline SQLite fallback
    const seeded = new B4WorkCore(dbPath);
    seeded.close();
    const { client, stderr } = await connectEntry({ B4WORK_URL: closed.baseUrl });
    try {
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name)).toContain("b4work_get_briefing");
      expect(stderr()).toContain("using direct SQLite");
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("never falls back to ambient B4WORK_TOKEN and never creates stray directories or agent.token files", async () => {
    const openSpace = core.createSpace({ name: "Open", template: "project" }).space;
    const closedSpace = core.createSpace({ name: "Closed", template: "project" }).space;
    core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });
    core.createItem({ spaceId: openSpace.id, title: "Visible open item" });
    core.createItem({ spaceId: closedSpace.id, title: "Secret closed item" });

    const daemon = await listen(
      createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN }),
    );
    try {
      // 1. Explicit B4WORK_URL + B4WORK_TOKEN (missing B4WORK_AGENT_TOKEN) fails with a clear error
      //    and never creates stray parent directories or agent.token on disk.
      const strayParent = join(dir, "missing-nested-dir");
      const strayDb = join(strayParent, "state.sqlite");
      const urlWithHumanToken = await runEntry({
        B4WORK_DB_PATH: strayDb,
        B4WORK_URL: daemon.baseUrl,
        B4WORK_TOKEN: HUMAN_TOKEN,
      });
      expect(urlWithHumanToken.code).toBe(1);
      expect(urlWithHumanToken.stderr).toContain("B4WORK_AGENT_TOKEN");
      expect(urlWithHumanToken.stderr).toContain("B4WORK_TOKEN");
      expect(existsSync(strayParent)).toBe(false);

      // 2. Explicit B4WORK_URL + valid B4WORK_AGENT_TOKEN connects without touching stray DB dir.
      const remoteConnected = await connectEntry({
        B4WORK_DB_PATH: strayDb,
        B4WORK_URL: daemon.baseUrl,
        B4WORK_AGENT_TOKEN: AGENT_TOKEN,
        B4WORK_TOKEN: HUMAN_TOKEN,
      });
      try {
        const res = await remoteConnected.client.callTool({
          name: "b4work_list_items",
          arguments: {},
        });
        const text = JSON.stringify(res.content);
        expect(text).toContain("Visible open item");
        expect(text).not.toContain("Secret closed item");
      } finally {
        await remoteConnected.client.close();
      }
      expect(existsSync(strayParent)).toBe(false);

      // 3. Unreachable B4WORK_URL + missing DB path fails closed without creating stray dirs or agent.token.
      const deadDaemon = await listen(
        createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN }),
      );
      await deadDaemon.close();
      const unreachableMissing = await runEntry({
        B4WORK_DB_PATH: strayDb,
        B4WORK_URL: deadDaemon.baseUrl,
      });
      expect(unreachableMissing.code).toBe(1);
      expect(unreachableMissing.stderr).toContain("does not exist");
      expect(existsSync(strayParent)).toBe(false);

      // 4. Local PID discovery with ambient B4WORK_TOKEN and NO agent.token file MUST NOT fall back
      //    to B4WORK_TOKEN (must fail with 401 token mismatch instead of escalating to human!).
      writeFileSync(
        `${dbPath}.pid`,
        JSON.stringify({ pid: process.pid, host: "127.0.0.1", port: daemon.port }),
      );
      const ambientOnly = await runEntry({ B4WORK_TOKEN: HUMAN_TOKEN });
      expect(ambientOnly.code).toBe(1);
      expect(ambientOnly.stderr).toContain("token mismatch");
      expect(existsSync(join(dir, "agent.token"))).toBe(false);

      // 5. Local PID discovery with ambient B4WORK_TOKEN AND agent.token authenticates strictly as
      //    the scoped agent principal (closed Space stays hidden).
      writeFileSync(join(dir, "agent.token"), `${AGENT_TOKEN}\n`, { mode: 0o600 });
      const scopedLocal = await connectEntry({ B4WORK_TOKEN: HUMAN_TOKEN });
      try {
        const res = await scopedLocal.client.callTool({
          name: "b4work_list_items",
          arguments: {},
        });
        const text = JSON.stringify(res.content);
        expect(text).toContain("Visible open item");
        expect(text).not.toContain("Secret closed item");
      } finally {
        await scopedLocal.client.close();
      }
    } finally {
      await daemon.close();
    }
  });
});
