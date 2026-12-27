import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

describe("serving the built web app", () => {
  let core: B4WorkCore;
  let webDistDir: string;
  let get: (path: string) => Promise<Response>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    webDistDir = mkdtempSync(join(tmpdir(), "b4work-static-"));
    mkdirSync(join(webDistDir, "assets"));
    writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>B4Work</title>");
    writeFileSync(join(webDistDir, "manifest.webmanifest"), "{}");
    writeFileSync(join(webDistDir, "assets/TodayView-abc123.js"), "export {};");
    const app = createApp(core, { authToken: "test-secret-token-0123456789", webDistDir });
    get = async (path) => app.request(path, { headers: { host: "127.0.0.1:4310" } });
  });

  afterEach(() => {
    core.close();
    rmSync(webDistDir, { recursive: true, force: true });
  });

  it("lets browsers keep hashed files for good, and check the rest for updates", async () => {
    const cacheControl = async (path: string) => (await get(path)).headers.get("cache-control");
    expect(await cacheControl("/assets/TodayView-abc123.js")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(await cacheControl("/manifest.webmanifest")).toBe("no-cache");
    expect(await cacheControl("/")).toBe("no-cache");
    expect(await cacheControl("/today")).toBe("no-cache");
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
});
