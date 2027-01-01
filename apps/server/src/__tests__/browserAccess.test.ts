import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  B4WorkCore,
  buildWorkspaceJsonExport,
  createSqliteBackup,
  restoreSqliteBackup,
} from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { resolveOpenUrl } from "../cli-app.ts";

const HUMAN_TOKEN = "browser-access-human-token-1234567890";
const AGENT_TOKEN = "browser-access-agent-token-0987654321";
const HOST = "127.0.0.1:4311";

const humanHeaders = (extra: Record<string, string> = {}) => ({
  host: HOST,
  authorization: `Bearer ${HUMAN_TOKEN}`,
  "content-type": "application/json",
  ...extra,
});

const agentHeaders = (extra: Record<string, string> = {}) => ({
  host: HOST,
  authorization: `Bearer ${AGENT_TOKEN}`,
  "content-type": "application/json",
  ...extra,
});

function extractCookiePair(res: Response): string {
  const header = res.headers.get("set-cookie");
  if (!header) throw new Error("Expected Set-Cookie header");
  return header.split(";")[0] ?? "";
}

describe("shared-computer browser access and one-time handoff (#118)", () => {
  let tmpDir: string;
  let dbPath: string;
  let webDistDir: string;
  let core: B4WorkCore;
  let now: number;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "b4work-browser-access-"));
    dbPath = join(tmpDir, "data", "state.sqlite");
    mkdirSync(join(tmpDir, "data"), { recursive: true });
    webDistDir = join(tmpDir, "web");
    mkdirSync(webDistDir, { recursive: true });
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>B4Work</title>");

    core = new B4WorkCore(dbPath);
    now = Date.parse("2026-12-26T12:00:00.000Z");
    app = createApp(core, {
      authToken: HUMAN_TOKEN,
      agentToken: AGENT_TOKEN,
      webDistDir,
      allowAutoCookie: true,
      handoffTtlMs: 30_000,
      nowMs: () => now,
    });
  });

  afterEach(() => {
    core.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("auto-issues a session cookie by default, suppresses it immediately when enabled, and keeps existing sessions working", async () => {
    // Default setting is false and never leaks daemon.token contents
    const initialSettings = await app.request("/api/auth/settings", { headers: humanHeaders() });
    expect(initialSettings.status).toBe(200);
    const initialText = await initialSettings.text();
    expect(initialText).not.toContain(HUMAN_TOKEN);
    expect(JSON.parse(initialText)).toEqual({
      requireBrowserToken: false,
      tokenPath: join(tmpDir, "data", "daemon.token"),
      tokenFromEnv: false,
      autoCookieAllowed: true,
    });

    // Human bootstrap exposes requireBrowserToken
    const humanBootstrap = await app.request("/api/bootstrap", { headers: humanHeaders() });
    expect(humanBootstrap.status).toBe(200);
    const humanBootstrapBody = (await humanBootstrap.json()) as { requireBrowserToken?: boolean };
    expect(humanBootstrapBody.requireBrowserToken).toBe(false);

    // Default GET / on loopback sets HttpOnly SameSite=Strict cookie
    const firstVisit = await app.request("/", { headers: { host: HOST } });
    expect(firstVisit.status).toBe(200);
    const setCookie = firstVisit.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("b4work_token=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).not.toContain(HUMAN_TOKEN);
    const existingCookie = extractCookiePair(firstVisit);

    // Turn ON "Ask for the key in a new browser" via API (no daemon restart!)
    const enableRes = await app.request("/api/auth/settings", {
      method: "PUT",
      headers: humanHeaders({ cookie: existingCookie }),
      body: JSON.stringify({ requireBrowserToken: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(await enableRes.json()).toMatchObject({ requireBrowserToken: true });

    // Existing browser session keeps working
    const stillSignedIn = await app.request("/api/items", {
      headers: { host: HOST, cookie: existingCookie },
    });
    expect(stillSignedIn.status).toBe(200);

    // New browser without cookie gets NO Set-Cookie on GET / and 401 on /api/items
    const newBrowserHome = await app.request("/", { headers: { host: HOST } });
    expect(newBrowserHome.status).toBe(200);
    expect(newBrowserHome.headers.get("set-cookie")).toBeNull();

    const newBrowserApi = await app.request("/api/items", { headers: { host: HOST } });
    expect(newBrowserApi.status).toBe(401);

    // Agent token cannot unlock via POST /api/auth/session
    const agentLogin = await app.request("/api/auth/session", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ token: AGENT_TOKEN }),
    });
    expect(agentLogin.status).toBe(401);

    // Human token unlocks via POST /api/auth/session
    const unlock = await app.request("/api/auth/session", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ token: HUMAN_TOKEN }),
    });
    expect(unlock.status).toBe(200);
    expect(unlock.headers.get("set-cookie")).toContain("b4work_token=");
    expect(unlock.headers.get("set-cookie")).not.toContain(HUMAN_TOKEN);
    const unlockedCookie = extractCookiePair(unlock);

    const afterUnlock = await app.request("/api/items", {
      headers: { host: HOST, cookie: unlockedCookie },
    });
    expect(afterUnlock.status).toBe(200);

    // Turning OFF takes effect immediately for new browsers without restart
    const disableRes = await app.request("/api/auth/settings", {
      method: "PUT",
      headers: humanHeaders(),
      body: JSON.stringify({ requireBrowserToken: false }),
    });
    expect(disableRes.status).toBe(200);
    const autoAgain = await app.request("/", { headers: { host: HOST } });
    expect(autoAgain.status).toBe(200);
    expect(autoAgain.headers.get("set-cookie")).toContain("b4work_token=");
  });

  it("issues short-lived single-use handoff codes that set the cookie, strip the URL, and fail on replay or expiry", async () => {
    core.setRequireBrowserToken(true);

    // Issue code via POST /api/auth/handoff
    const issueRes = await app.request("/api/auth/handoff", {
      method: "POST",
      headers: humanHeaders(),
      body: "{}",
    });
    expect(issueRes.status).toBe(201);
    expect(issueRes.headers.get("cache-control")).toBe("no-store, private");
    const { code, expiresAt } = (await issueRes.json()) as { code: string; expiresAt: string };
    expect(code.length).toBeGreaterThanOrEqual(32);
    expect(code).not.toContain(HUMAN_TOKEN);
    expect(Date.parse(expiresAt)).toBe(now + 30_000);

    // HEAD probe must NOT consume the one-time code or set a cookie
    const headProbe = await app.request(`/?handoff=${encodeURIComponent(code)}`, {
      method: "HEAD",
      headers: { host: HOST },
    });
    expect(headProbe.headers.get("set-cookie")).toBeNull();

    // GET /today?item=abc&handoff=<code> sets HttpOnly SameSite=Strict cookie and redirects cleanly
    const redeem = await app.request(`/today?item=abc&handoff=${encodeURIComponent(code)}`, {
      headers: { host: HOST },
    });
    expect(redeem.status).toBe(302);
    expect(redeem.headers.get("location")).toBe("/today?item=abc");
    expect(redeem.headers.get("cache-control")).toBe("no-store, private");
    expect(redeem.headers.get("referrer-policy")).toBe("no-referrer");
    expect(redeem.headers.get("x-frame-options")).toBe("DENY");
    const handoffSetCookie = redeem.headers.get("set-cookie") ?? "";
    expect(handoffSetCookie).toContain("b4work_token=");
    expect(handoffSetCookie).toContain("HttpOnly");
    expect(handoffSetCookie).toContain("SameSite=Strict");
    expect(handoffSetCookie).not.toContain(HUMAN_TOKEN);
    expect(handoffSetCookie).not.toContain(code);

    const cookie = extractCookiePair(redeem);
    expect((await app.request("/api/items", { headers: { host: HOST, cookie } })).status).toBe(200);

    // Replaying the same code fails on both GET /?handoff= and POST /api/auth/session
    const replayGet = await app.request(`/?handoff=${encodeURIComponent(code)}`, {
      headers: { host: HOST },
    });
    expect(replayGet.status).toBe(200);
    expect(replayGet.headers.get("set-cookie")).toBeNull();

    const replayPost = await app.request("/api/auth/session", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(replayPost.status).toBe(401);
    expect(replayPost.headers.get("set-cookie")).toBeNull();

    // Handoff code can also be exchanged once via POST /api/auth/session
    const issue2 = await app.request("/api/auth/handoff", {
      method: "POST",
      headers: humanHeaders(),
      body: "{}",
    });
    const { code: code2 } = (await issue2.json()) as { code: string };
    const sessionExchange = await app.request("/api/auth/session", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ code: code2 }),
    });
    expect(sessionExchange.status).toBe(200);
    expect(sessionExchange.headers.get("set-cookie")).toContain("b4work_token=");
    expect(
      (
        await app.request("/api/auth/session", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json" },
          body: JSON.stringify({ code: code2 }),
        })
      ).status,
    ).toBe(401);

    // Expired code fails on both GET and POST
    const issue3 = await app.request("/api/auth/handoff", {
      method: "POST",
      headers: humanHeaders(),
      body: "{}",
    });
    const { code: expiredCode } = (await issue3.json()) as { code: string };
    now += 30_000;
    const expiredGet = await app.request(`/?handoff=${encodeURIComponent(expiredCode)}`, {
      headers: { host: HOST },
    });
    expect(expiredGet.headers.get("set-cookie")).toBeNull();
    const expiredPost = await app.request("/api/auth/session", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ code: expiredCode }),
    });
    expect(expiredPost.status).toBe(401);

    // Duplicate handoff parameters are rejected
    const issue4 = await app.request("/api/auth/handoff", {
      method: "POST",
      headers: humanHeaders(),
      body: "{}",
    });
    const { code: dupCode } = (await issue4.json()) as { code: string };
    const dupRes = await app.request(
      `/?handoff=${encodeURIComponent(dupCode)}&handoff=${encodeURIComponent(dupCode)}`,
      { headers: { host: HOST } },
    );
    expect(dupRes.headers.get("set-cookie")).toBeNull();

    // Protocol-relative redirect paths are normalized to same-origin relative paths
    const openRedirect = await app.request(
      `//evil.example.com?handoff=${encodeURIComponent(dupCode)}`,
      { headers: { host: HOST } },
    );
    expect(openRedirect.status).toBe(302);
    expect(openRedirect.headers.get("location")).toBe("/evil.example.com");
  });

  it("blocks agents and unauthenticated callers from browser access settings and handoff", async () => {
    // Unauthenticated callers get 401
    expect((await app.request("/api/auth/settings", { headers: { host: HOST } })).status).toBe(401);
    expect(
      (
        await app.request("/api/auth/settings", {
          method: "PUT",
          headers: { host: HOST, "content-type": "application/json" },
          body: JSON.stringify({ requireBrowserToken: true }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await app.request("/api/auth/handoff", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(401);

    // Scoped agent token gets 403 on settings and handoff
    for (const [method, path, body] of [
      ["GET", "/api/auth/settings", undefined],
      ["PUT", "/api/auth/settings", { requireBrowserToken: true }],
      ["POST", "/api/auth/handoff", {}],
    ] as const) {
      const res = await app.request(path, {
        method,
        headers: agentHeaders(),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ code: "FORBIDDEN" });
    }

    // Agent bootstrap never leaks requireBrowserToken
    core.setRequireBrowserToken(true);
    const agentBootstrap = await app.request("/api/bootstrap", { headers: agentHeaders() });
    expect(agentBootstrap.status).toBe(200);
    const agentPayload = (await agentBootstrap.json()) as Record<string, unknown>;
    expect("requireBrowserToken" in agentPayload).toBe(false);

    // Core-level defense in depth blocks agent actors directly
    expect(() =>
      core.setRequireBrowserToken(false, { actor: { type: "agent", id: "codex" } }),
    ).toThrow(/Only a human user/);
  });

  it("keeps requireBrowserToken per-computer across exports and backup restores", async () => {
    core.setRequireBrowserToken(false);
    const backup = createSqliteBackup(core);

    // Turn it ON on this computer after the backup
    core.setRequireBrowserToken(true);
    expect(core.getRequireBrowserToken()).toBe(true);

    // Exports omit the computer-local setting
    const exported = buildWorkspaceJsonExport(core);
    expect("require_browser_token" in exported.appState).toBe(false);

    // Restoring the older backup (where it was false) preserves this computer's true setting
    await restoreSqliteBackup({
      backupPath: join(tmpDir, "data", "backups", backup.filename),
      targetDbPath: dbPath,
      isOpen: true,
    });
    expect(core.getRequireBrowserToken()).toBe(true);
  });

  it("builds a one-time handoff URL for b4work open without placing daemon.token in the URL", async () => {
    const baseUrl = `http://${HOST}`;
    const openUrl = await resolveOpenUrl(baseUrl, HUMAN_TOKEN, (input, init) => {
      const url = typeof input === "string" ? new URL(input) : new URL(input.toString());
      return Promise.resolve(app.request(url.pathname + url.search, init));
    });
    expect(openUrl).not.toContain(HUMAN_TOKEN);
    const parsed = new URL(openUrl);
    expect(parsed.origin).toBe(baseUrl);
    const code = parsed.searchParams.get("handoff");
    expect(code).toBeTruthy();

    // Redeeming that URL signs the browser in even when requireBrowserToken is true
    core.setRequireBrowserToken(true);
    const res = await app.request(`${parsed.pathname}${parsed.search}`, {
      headers: { host: HOST },
    });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    expect(res.headers.get("set-cookie")).toContain("b4work_token=");

    // Without a token or on failure, falls back cleanly to plain baseUrl
    expect(await resolveOpenUrl(baseUrl, null)).toBe(baseUrl);
    expect(
      await resolveOpenUrl(baseUrl, "wrong-token", (input, init) => {
        const url = typeof input === "string" ? new URL(input) : new URL(input.toString());
        return Promise.resolve(app.request(url.pathname + url.search, init));
      }),
    ).toBe(baseUrl);
  });

  it("guards GET * auto-cookie with Sec-Fetch-Site and Cache-Control: no-store, private", async () => {
    // Allowed navigation contexts get Set-Cookie + Cache-Control: no-store, private
    for (const extra of [{}, { "sec-fetch-site": "none" }, { "sec-fetch-site": "same-origin" }]) {
      const res = await app.request("/", { headers: { host: HOST, ...extra } });
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toContain("b4work_token=");
      expect(res.headers.get("cache-control")).toBe("no-store, private");
    }

    // Cross-site / same-site (another localhost port) fetches MUST NOT receive Set-Cookie
    for (const site of ["same-site", "cross-site", "Same-Site"]) {
      const res = await app.request("/", { headers: { host: HOST, "sec-fetch-site": site } });
      expect(res.status, site).toBe(200);
      expect(res.headers.get("set-cookie"), site).toBeNull();
      expect(res.headers.get("cache-control"), site).toBe("no-cache");
    }
  });

  it("throttles repeated failed POST /api/auth/session attempts with exponential backoff and resets on success", async () => {
    const postLogin = (token: string) =>
      app.request("/api/auth/session", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });

    // First 5 failures return 401; the 5th engages a 1s backoff window
    for (let i = 0; i < 5; i += 1) {
      const bad = await postLogin("wrong-token");
      expect(bad.status).toBe(401);
      expect(bad.headers.get("cache-control")).toBe("no-store, private");
    }

    // Immediate next attempt (even with valid token) is throttled with 429 + Retry-After
    const throttled = await postLogin(HUMAN_TOKEN);
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("retry-after")).toBe("1");
    expect(throttled.headers.get("cache-control")).toBe("no-store, private");
    expect(await throttled.json()).toMatchObject({ code: "TOO_MANY_REQUESTS" });

    // After 1s expires, another failure doubles backoff to 2s
    now += 1_000;
    expect((await postLogin("wrong-token-again")).status).toBe(401);
    const throttled2 = await postLogin(HUMAN_TOKEN);
    expect(throttled2.status).toBe(429);
    expect(throttled2.headers.get("retry-after")).toBe("2");

    // After 2s expires, a valid login succeeds and resets the failure counter
    now += 2_000;
    const ok = await postLogin(HUMAN_TOKEN);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toContain("b4work_token=");

    // A single subsequent wrong attempt does not trigger immediate throttling
    expect((await postLogin("wrong-after-reset")).status).toBe(401);
    expect((await postLogin(HUMAN_TOKEN)).status).toBe(200);
  });

  it("rejects non-object JSON payloads on object-spread routes and returns JSON 404 for unknown /api/* routes", async () => {
    const { space } = core.createSpace({ name: "HttpContract" });
    const item = core.createItem({ spaceId: space.id, title: "Target item" });
    const page = core.createPage({ spaceId: space.id, title: "Target page", contentMd: "Hello" });
    const label = core.createLabel({ spaceId: space.id, name: "urgent" });

    for (const badBody of ["[]", "null", '"hello"', "123", "true"]) {
      for (const [method, path] of [
        ["PATCH", `/api/items/${item.id}`],
        ["PATCH", `/api/spaces/${space.id}`],
        ["PATCH", `/api/pages/${page.id}`],
        ["POST", `/api/labels/${label.id}/promote`],
        ["POST", `/api/items/${item.id}/duplicate`],
      ] as const) {
        const res = await app.request(path, {
          method,
          headers: humanHeaders(),
          body: badBody,
        });
        expect(res.status, `${method} ${path} with ${badBody}`).toBe(400);
        expect(await res.json(), `${method} ${path} with ${badBody}`).toMatchObject({
          code: "VALIDATION",
        });
      }
    }

    // Unknown /api/* routes return JSON 404 across HTTP methods (with and without webDistDir)
    for (const method of ["GET", "POST", "PATCH", "DELETE"] as const) {
      const res = await app.request("/api/does-not-exist", {
        method,
        headers: humanHeaders(),
        ...(method === "POST" || method === "PATCH" ? { body: "{}" } : {}),
      });
      expect(res.status, `with webDistDir ${method}`).toBe(404);
      expect(await res.json(), `with webDistDir ${method}`).toEqual({
        error: "Not found",
        code: "NOT_FOUND",
      });
    }

    const apiOnlyApp = createApp(core, { authToken: HUMAN_TOKEN, agentToken: AGENT_TOKEN });
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const res = await apiOnlyApp.request("/api/does-not-exist", {
        method,
        headers: humanHeaders(),
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status, `api-only ${method}`).toBe(404);
      expect(await res.json(), `api-only ${method}`).toEqual({
        error: "Not found",
        code: "NOT_FOUND",
      });
    }
  });
});
