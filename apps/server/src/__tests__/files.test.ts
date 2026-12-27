import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddedFile } from "@b4work/contracts";
import { MAX_FILE_BYTES } from "@b4work/contracts";
import { B4WorkCore } from "@b4work/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../app.ts";

const HOST = "127.0.0.1:4310";
const TOKENS = {
  authToken: "files-human-token-1234567890",
  agentToken: "files-agent-token-0987654321",
  calendarToken: "files-calendar-token-12345678901234567890",
};
const MISSING = `/files/${"0".repeat(32)}/missing.png`;

describe("Files over HTTP", () => {
  let dir: string;
  let core: B4WorkCore;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-files-http-"));
    core = new B4WorkCore(join(dir, "state.sqlite"));
    writeFileSync(join(dir, "index.html"), "<!doctype html><title>B4Work</title>");
    app = createApp(core, { ...TOKENS, webDistDir: dir });
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const signedIn = { host: HOST, authorization: `Bearer ${TOKENS.authToken}` };
  const upload = (
    name: string,
    content: string | Uint8Array,
    headers: Record<string, string> = { "content-type": "application/octet-stream" },
  ) =>
    app.request(`/api/files?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { ...signedIn, ...headers },
      body: content,
    });
  const add = async (name: string, content?: string | Uint8Array): Promise<AddedFile> => {
    const response = await upload(name, content ?? "content");
    expect(response.status).toBe(201);
    return ((await response.json()) as { file: AddedFile }).file;
  };
  const get = (address: string, headers: Record<string, string> = signedIn) =>
    app.request(address, { headers });

  it("gives back what was added, byte for byte", async () => {
    const content = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 7) % 256);
    const file = await add("Photo (1).PNG", content);
    expect(file.name).toBe("Photo (1).PNG");
    expect(file.sizeBytes).toBe(70_000);

    const response = await get(file.address);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(content);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toContain("immutable");
    expect(response.headers.get("cache-control")).toContain("private");
  });

  it("shows pictures, texts and PDF files, and saves everything else", async () => {
    const answerFor = async (name: string) => {
      const { headers } = await get((await add(name)).address);
      return [headers.get("content-type"), headers.get("content-disposition")];
    };
    expect(await answerFor("a.webp")).toEqual(["image/webp", null]);
    expect(await answerFor("a.pdf")).toEqual(["application/pdf", null]);
    expect(await answerFor("notes.md")).toEqual(["text/plain; charset=utf-8", null]);
    const saved = ["application/octet-stream", "attachment"];
    expect(await answerFor("page.html")).toEqual(saved);
    expect(await answerFor("data.xml")).toEqual(saved);
    expect(await answerFor("Makefile")).toEqual(saved);
  });

  it("never lets a file run anything", async () => {
    const script = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const { address } = await add("logo.svg", script);
    const { headers } = await get(address);
    expect(headers.get("content-type")).toBe("image/svg+xml");
    expect(headers.get("content-security-policy")).toMatch(/^default-src 'none';.* sandbox$/);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("cross-origin-resource-policy")).toBe("same-origin");
  });

  it("only shows files to those who are signed in", async () => {
    const { address } = await add("photo.png");
    expect((await get(address, { host: HOST })).status).toBe(401);
    expect((await get(MISSING, { host: HOST })).status).toBe(401);
    expect((await get(`${address}?token=${TOKENS.calendarToken}`, { host: HOST })).status).toBe(
      401,
    );
    expect((await get(address, { ...signedIn, host: "evil.example.com" })).status).toBe(403);

    const start = await get("/", { host: HOST });
    const cookie = start.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect((await get(address, { host: HOST, cookie })).status).toBe(200);
    // Another program on this computer, whose pages send the cookie along
    const elsewhere = { host: HOST, cookie, "sec-fetch-site": "same-site" };
    expect((await get(address, elsewhere)).status).toBe(403);
  });

  it("takes no files from other sites", async () => {
    // Browsers send these types for any site without asking
    for (const type of ["text/plain", "multipart/form-data", "application/x-www-form-urlencoded"]) {
      expect((await upload("a.png", "x", { "content-type": type })).status, type).toBe(415);
    }
    const foreign = {
      "content-type": "application/octet-stream",
      origin: "https://evil.example.com",
    };
    expect((await upload("a.png", "x", foreign)).status).toBe(403);
    expect(readdirSync(dir)).not.toContain("files");
  });

  it("says what is wrong with a file that it can't take", async () => {
    const problem = async (response: Response) => [response.status, await response.json()];
    expect(await problem(await upload("nothing.txt", ""))).toEqual([
      422,
      { error: "“nothing.txt” is empty.", code: "VALIDATION" },
    ]);
    const large = new Uint8Array(MAX_FILE_BYTES + 1);
    const tooLarge = {
      error: "“holiday.mov” is too large. Files can have up to 50 MB.",
      code: "PAYLOAD_TOO_LARGE",
    };
    expect(await problem(await upload("holiday.mov", large))).toEqual([413, tooLarge]);
    // It doesn't read on when a request says so itself
    const announced = {
      "content-type": "application/octet-stream",
      "content-length": String(MAX_FILE_BYTES + 1),
    };
    expect(await problem(await upload("holiday.mov", "x", announced))).toEqual([413, tooLarge]);
    expect((await upload("", "x")).status).toBe(400);
  });

  it("says when a file is missing, instead of showing the app", async () => {
    const response = await get(MISSING);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("This file isn't on this computer.");
    expect(response.headers.get("cache-control")).toBeNull();
  });

  it("lets agents add files and read them", async () => {
    const asAgent = { host: HOST, authorization: `Bearer ${TOKENS.agentToken}` };
    const response = await upload("result.png", "a picture", {
      "content-type": "application/octet-stream",
      ...asAgent,
    });
    const { file } = (await response.json()) as { file: AddedFile };
    expect(await (await get(file.address, asAgent)).text()).toBe("a picture");
  });
});
