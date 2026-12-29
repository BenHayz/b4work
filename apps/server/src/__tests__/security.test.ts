import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import {
  buildAppContentSecurityPolicy,
  extractHostnameFromHostHeader,
  isAllowedOrigin,
} from "../security.ts";

const HUMAN_TOKEN = "security-test-human-token-0123456789";
const CALENDAR_TOKEN = "security-test-calendar-token-0123456789abcdef";

describe("Host header parsing and origin validation", () => {
  it("parses valid RFC 9110 Host headers with optional numeric ports", () => {
    expect(extractHostnameFromHostHeader("127.0.0.1")).toBe("127.0.0.1");
    expect(extractHostnameFromHostHeader("127.0.0.1:4310")).toBe("127.0.0.1");
    expect(extractHostnameFromHostHeader("127.0.0.1:1")).toBe("127.0.0.1");
    expect(extractHostnameFromHostHeader("127.0.0.1:65535")).toBe("127.0.0.1");
    expect(extractHostnameFromHostHeader("localhost")).toBe("localhost");
    expect(extractHostnameFromHostHeader("LOCALHOST:5173")).toBe("localhost");
    expect(extractHostnameFromHostHeader("[::1]")).toBe("[::1]");
    expect(extractHostnameFromHostHeader("[::1]:4310")).toBe("[::1]");
    expect(extractHostnameFromHostHeader("192.168.1.5:4310")).toBe("192.168.1.5");
    expect(extractHostnameFromHostHeader("b4work.example.com:443")).toBe("b4work.example.com");
  });

  it("rejects Host headers with userinfo (@), trailing suffixes, invalid ports, paths, or control chars", () => {
    for (const badHost of [
      undefined,
      "",
      "   ",
      "127.0.0.1:4711@example.com",
      "localhost@example.com",
      "[::1]@example.com",
      "[::1]:4711@example.com",
      "[::1]extra",
      "[::1]:",
      "[::1]:abc",
      "[::1]:0",
      "[::1]:65536",
      "[not-ipv6]",
      "::1",
      "127.0.0.1:",
      "127.0.0.1:0",
      "127.0.0.1:04310",
      "127.0.0.1:65536",
      "127.0.0.1:abc",
      ":4310",
      "127.0.0.1:4310/api/health",
      "127.0.0.1:4310\\evil",
      "127.0.0.1:4310?x=1",
      "127.0.0.1:4310#frag",
      "127.0.0.1\r\nX-Injected: 1",
      "127.0.0.1 4310",
    ]) {
      expect(extractHostnameFromHostHeader(badHost), String(badHost)).toBeNull();
    }
  });

  it("rejects spoofed Host userinfo differentials and origins with credentials in isAllowedOrigin", () => {
    expect(
      isAllowedOrigin("http://example.com", { hostHeader: "127.0.0.1:4711@example.com" }),
    ).toBe(false);
    expect(isAllowedOrigin("http://example.com", { hostHeader: "[::1]:4711@example.com" })).toBe(
      false,
    );
    const originWithCreds = new URL("http://127.0.0.1:4310");
    originWithCreds.username = "alex";
    originWithCreds.password = "demo";
    expect(isAllowedOrigin(originWithCreds.href, { hostHeader: "127.0.0.1:4310" })).toBe(false);
    expect(isAllowedOrigin("http://127.0.0.1:4310", { hostHeader: "127.0.0.1:4310" })).toBe(true);
    expect(isAllowedOrigin("http://[::1]:4310", { hostHeader: "[::1]:4310" })).toBe(true);
  });

  it("tightens app CSP img-src to 'self' data: https: without cleartext http:", () => {
    const csp = buildAppContentSecurityPolicy("<!doctype html><title>B4Work</title>");
    expect(csp).toContain("img-src 'self' data: https:;");
    expect(csp).not.toContain("http:");
  });
});

describe("HTTP Host validation, ICS URL resolution, and CORS PUT preflight", () => {
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    core.setModuleConfig("calendar", { globalMode: "enabled" });
    core.createItem({ title: "Team standup", scheduledFor: "2026-12-24" });
    app = createApp(core, {
      authToken: HUMAN_TOKEN,
      calendarToken: CALENDAR_TOKEN,
      allowDevViteOrigin: true,
      devVitePort: 5173,
      allowedOrigins: ["https://b4work.example.com"],
    });
  });

  afterEach(() => {
    core.close();
  });

  it("blocks Host: 127.0.0.1:4711@example.com + Origin: http://example.com on /api/health and /api/calendar.ics", async () => {
    const healthRes = await app.request("/api/health", {
      headers: {
        host: "127.0.0.1:4711@example.com",
        origin: "http://example.com",
      },
    });
    expect(healthRes.status).toBe(403);
    expect(await healthRes.json()).toMatchObject({ code: "FORBIDDEN", error: "Forbidden host" });
    expect(healthRes.headers.get("access-control-allow-origin")).toBeNull();

    const icsSpoofRes = await app.request(`/api/calendar.ics?token=${CALENDAR_TOKEN}`, {
      headers: {
        host: "127.0.0.1:4711@example.com",
        origin: "http://example.com",
      },
    });
    expect(icsSpoofRes.status).toBe(403);
    expect(await icsSpoofRes.json()).toMatchObject({ code: "FORBIDDEN", error: "Forbidden host" });

    const ipv6SpoofRes = await app.request(`/api/calendar.ics?token=${CALENDAR_TOKEN}`, {
      headers: {
        host: "[::1]:4711@example.com",
      },
    });
    expect(ipv6SpoofRes.status).toBe(403);

    // Legitimate loopback Host headers succeed and emit the exact loopback origin in ICS URLs
    const validIcsRes = await app.request(`/api/calendar.ics?token=${CALENDAR_TOKEN}`, {
      headers: { host: "127.0.0.1:4310" },
    });
    expect(validIcsRes.status).toBe(200);
    const icsText = await validIcsRes.text();
    expect(icsText).toContain("URL:http://127.0.0.1:4310/?item=");
    expect(icsText).not.toContain("example.com");

    const validIpv6IcsRes = await app.request(`/api/calendar.ics?token=${CALENDAR_TOKEN}`, {
      headers: { host: "[::1]:4310" },
    });
    expect(validIpv6IcsRes.status).toBe(200);
    expect(await validIpv6IcsRes.text()).toContain("URL:http://[::1]:4310/?item=");
  });

  it("includes PUT in Access-Control-Allow-Methods on allowed CORS preflight requests", async () => {
    for (const [origin, path] of [
      ["http://localhost:5173", "/api/modules/agents"],
      ["https://b4work.example.com", "/api/settings/email"],
      ["http://127.0.0.1:4310", "/api/auth/settings"],
    ] as const) {
      const res = await app.request(path, {
        method: "OPTIONS",
        headers: {
          host: "127.0.0.1:4310",
          origin,
          "access-control-request-method": "PUT",
          "access-control-request-headers": "authorization, content-type",
        },
      });
      expect(res.status, `${origin} ${path}`).toBe(204);
      expect(res.headers.get("access-control-allow-origin"), `${origin} ${path}`).toBe(origin);
      const allowMethods = res.headers.get("access-control-allow-methods") ?? "";
      expect(allowMethods, `${origin} ${path}`).toBe("GET, POST, PUT, PATCH, DELETE, OPTIONS");
      expect(allowMethods.split(",").map((m) => m.trim())).toContain("PUT");
    }

    // Disallowed origins are still rejected on PUT preflight
    const denied = await app.request("/api/settings/email", {
      method: "OPTIONS",
      headers: {
        host: "127.0.0.1:4310",
        origin: "http://evil.example",
        "access-control-request-method": "PUT",
      },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-methods")).toBeNull();
  });
});
