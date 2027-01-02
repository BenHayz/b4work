import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";
import { buildAppContentSecurityPolicy, extractInlineScriptHashes } from "../security.ts";

describe("serving the built web app", () => {
  let core: B4WorkCore;
  let webDistDir: string;
  let get: (path: string, headers?: Record<string, string>) => Promise<Response>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    webDistDir = mkdtempSync(join(tmpdir(), "b4work-static-"));
    mkdirSync(join(webDistDir, "assets"));
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>B4Work</title>");
    writeFileSync(join(webDistDir, "manifest.webmanifest"), "{}");
    writeFileSync(join(webDistDir, "assets/TodayView-abc123.js"), "export {};");
    const app = createApp(core, { authToken: "test-secret-token-0123456789", webDistDir });
    get = async (path, headers) =>
      app.request(path, { headers: { host: "127.0.0.1:4310", ...headers } });
  });

  afterEach(() => {
    core.close();
    rmSync(webDistDir, { recursive: true, force: true });
  });

  it("lets browsers keep hashed files for good, and check the rest for updates", async () => {
    const cacheControl = async (path: string, headers?: Record<string, string>) =>
      (await get(path, headers)).headers.get("cache-control");
    expect(await cacheControl("/assets/TodayView-abc123.js")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await cacheControl("/manifest.webmanifest")).toBe("no-cache");
    // Loopback HTML page requests that auto-issue Set-Cookie must not be cached
    const start = await get("/");
    expect(start.headers.get("set-cookie")).toContain("b4work_token=");
    expect(start.headers.get("cache-control")).toBe("no-store, private");
    expect(await cacheControl("/today")).toBe("no-store, private");
    // HTML page requests that do not issue Set-Cookie keep Cache-Control: no-cache
    const noAutoCookie = await get("/", { "sec-fetch-site": "cross-site" });
    expect(noAutoCookie.headers.get("set-cookie")).toBeNull();
    expect(noAutoCookie.headers.get("cache-control")).toBe("no-cache");
    expect(await cacheControl("/today", { "sec-fetch-site": "cross-site" })).toBe("no-cache");
  });

  it("says a file from another version is gone instead of answering with the start page", async () => {
    const gone = await get("/assets/TodayView-old456.js");
    expect(gone.status).toBe(404);
    expect(gone.headers.get("cache-control")).toBeNull();

    const screen = await get("/s/some-space");
    expect(screen.status).toBe(200);
    expect(screen.headers.get("content-type")).toMatch(/^text\/html/);
  });

  it("serves the manifest under the type browsers expect", async () => {
    const res = await get("/manifest.webmanifest");
    expect(res.headers.get("content-type")).toMatch(/^application\/manifest\+json/);
  });

  it("serves a strict Content-Security-Policy with dynamic SHA-256 hashes on HTML pages", async () => {
    const inlineBody = "\n  document.documentElement.dataset.theme = 'dark';\n";
    const expectedHash = `'sha256-${createHash("sha256").update(inlineBody, "utf8").digest("base64")}'`;
    writeFileSync(
      join(webDistDir, "index.html"),
      `<!doctype html><head><script>${inlineBody}</script></head><body><script type="module" src="/assets/TodayView-abc123.js"></script></body>`,
    );

    for (const path of ["/", "/today", "/add", "/focus", "/s/some-space", "/?handoff=invalid"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("content-security-policy"), path).toBe(
        [
          "default-src 'self'",
          `script-src 'self' ${expectedHash}`,
          "style-src 'self'",
          "img-src 'self' data: https:",
          "connect-src 'self'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ].join("; "),
      );
    }

    // Recomputes automatically if index.html changes without inline scripts
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>Updated</title>");
    const updated = await get("/");
    expect(updated.headers.get("content-security-policy")).toContain("script-src 'self';");

    // Non-HTML assets do not receive the HTML document CSP
    const jsRes = await get("/assets/TodayView-abc123.js");
    expect(jsRes.headers.get("content-security-policy")).toBeNull();
  });

  it("normalizes CRLF line endings when hashing inline scripts and ignores external scripts", () => {
    const html = [
      "<script>const a = 1;\r\nconst b = 2;</script>",
      '<script type="module" src="/src/main.tsx">ignored</script>',
      "<script>const a = 1;\nconst b = 2;</script>",
    ].join("");
    const expected = `'sha256-${createHash("sha256").update("const a = 1;\nconst b = 2;", "utf8").digest("base64")}'`;
    expect(extractInlineScriptHashes(html)).toEqual([expected]);
    expect(buildAppContentSecurityPolicy(html)).toContain(`script-src 'self' ${expected};`);
  });
});
