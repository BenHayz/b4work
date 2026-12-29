import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { MAX_FILE_BYTES } from "@b4work/contracts";
import { addFile, B4WorkCore, findFile } from "@b4work/core";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.ts";
import { connectToDaemon, openDataFile } from "../mcp/api.ts";
import { readRegularFileNoFollow } from "../mcp/fileTools.ts";
import { readPicture } from "../mcp/pictures.ts";
import { createMcpServer } from "../mcp/server.ts";
import { findWorkFolders } from "../mcp/workFolders.ts";
import { connectAgent } from "./agent.ts";

const AGENT = "a-token-for-agents-0123456789";
/** Neither a folder that anyone works in, nor a temporary one */
const ELSEWHERE = import.meta.filename;

/** The start of a picture, which says how large it is. */
function png(width: number, height: number, bytes = 24): Buffer {
  const picture = Buffer.alloc(bytes);
  picture.write("\x89PNG\r\n\x1a\n", "latin1");
  picture.writeUInt32BE(width, 16);
  picture.writeUInt32BE(height, 20);
  return picture;
}

describe("Files for agents", () => {
  let dir: string;
  let core: B4WorkCore;
  let cleanups: Array<() => unknown>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-mcp-files-"));
    core = new B4WorkCore(join(dir, "data", "state.sqlite"));
    cleanups = [() => rmSync(dir, { recursive: true, force: true }), () => core.close()];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  async function startDaemon(): Promise<string> {
    const { fetch } = createApp(core, { authToken: "a-token-for-people", agentToken: AGENT });
    const server = serve({ fetch, hostname: "127.0.0.1", port: 0 });
    if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async function connect(options: Parameters<typeof connectAgent>[1] = {}) {
    const agent = await connectAgent(await openDataFile(core), options);
    cleanups.push(agent.close);
    return agent;
  }

  const add = (name: string, content: string | Uint8Array) =>
    addFile(core, { name, content: Buffer.from(content) }).address;

  describe.each([
    ["while B4Work runs", async () => connectToDaemon(await startDaemon(), AGENT)],
    ["with its data file, while it doesn't", () => openDataFile(core)],
  ])("%s", (_, open) => {
    it("adds a file, puts it into a text, and looks at it again", async () => {
      const agent = await connectAgent(await open());
      cleanups.push(agent.close);
      const picture = png(1280, 800);
      const path = join(dir, "The new menu.png");
      writeFileSync(path, picture);

      const { markdown } = await agent.use("add_file", { path });
      expect(markdown).toMatch(/^!\[The new menu\]\(\/files\/[0-9a-f]{32}\/The-new-menu\.png\)$/);
      const { id } = await agent.use("create_item", { title: "Menu", description: markdown });
      const { description } = await agent.use("get_item", { itemId: id });
      const address = /\((.*)\)/.exec(description)?.[1];

      expect(await agent.see("get_file", { address })).toEqual({
        facts: { name: "The-new-menu.png", sizeBytes: 24, width: 1280, height: 800 },
        type: "image/png",
        data: picture.toString("base64"),
      });

      // Uploading a new file, sharing it only in an agent comment, and reading it back works cleanly
      const commentPic = png(640, 480);
      const commentPicPath = join(dir, "New shop page.png");
      writeFileSync(commentPicPath, commentPic);
      const { markdown: commentMarkdown } = await agent.use("add_file", { path: commentPicPath });
      await agent.use("add_comment", { itemId: id, text: `It works now:\n\n${commentMarkdown}` });
      const commentAddr = /\((.*)\)/.exec(commentMarkdown)?.[1];
      expect(await agent.see("get_file", { address: commentAddr })).toEqual({
        facts: { name: "New-shop-page.png", sizeBytes: 24, width: 640, height: 480 },
        type: "image/png",
        data: commentPic.toString("base64"),
      });

      expect(await agent.fail("get_file", { address: `/files/${"0".repeat(32)}/x.png` })).toBe(
        "Error: This file isn't on this computer.",
      );
    });
  });

  it("reads what a text file says, and where the rest of a long one is", async () => {
    const agent = await connect({ filesDir: core.filesDir });
    const short = add("Prices.csv", "Bread;3,20 €");
    expect(await agent.use("get_file", { address: short })).toEqual({
      name: "Prices.csv",
      sizeBytes: 14,
      text: "Bread;3,20 €",
    });
    const long = add("server.log", "a".repeat(20_001));
    expect(await agent.use("get_file", { address: long })).toEqual({
      name: "server.log",
      sizeBytes: 20_001,
      text: "a".repeat(20_000),
      note: "There is more",
      path: findFile(core.filesDir, long),
    });
  });

  it("learns where a file is that it can't look at here", async () => {
    const pdf = add("Offer.pdf", Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0, 0xff]));
    const here = await connect({ filesDir: core.filesDir });
    const facts = { name: "Offer.pdf", sizeBytes: 6, note: "Neither a picture nor a text" };
    expect(await here.use("get_file", { address: pdf })).toEqual({
      ...facts,
      path: findFile(core.filesDir, pdf),
    });
    // B4Work can run on another computer
    const away = await connect({ filesDir: join(dir, "nothing-here") });
    expect(await away.use("get_file", { address: pdf })).toEqual(facts);

    for (const [name, picture] of [
      ["Long page.png", png(1200, 8001)],
      ["Poster.png", png(4000, 4000, 4 * 1024 * 1024)],
    ] as const) {
      const answer = await here.use("get_file", { address: add(name, picture) });
      expect(answer, name).toMatchObject({ note: "Too large to show here", path: /\.png$/ });
    }
  });

  it("takes files from where the agent works, and tells it where that is", async () => {
    const own = dirname(ELSEWHERE);
    // Tell findWorkFolders which folder counts as temporary so this passes even when the repository
    // itself is checked out under /tmp or os.tmpdir() (issue #17).
    const tempDir = join(dir, "temp");
    mkdirSync(tempDir);
    const tempFolders = [tempDir];

    const everywhere = await connect({ startedIn: dir, tempFolders });
    const refused = await everywhere.fail("add_file", { path: ELSEWHERE });
    expect(refused).toMatch(/^Error: You can add files from (\/|[A-Z]:\\)/);
    expect(refused).toMatch(/If the user wants this one in B4Work, copy it there first\.$/);
    if (process.platform !== "win32") {
      // Also when it is made to look like a file in there
      symlinkSync(ELSEWHERE, join(dir, "link.ts"));
      expect(await everywhere.fail("add_file", { path: join(dir, "link.ts") })).toBe(refused);
    }

    // Files inside the temporary folder are still allowed
    const scratchFile = join(tempDir, "note.txt");
    writeFileSync(scratchFile, "draft");
    const scratchAdded = await everywhere.use("add_file", { path: scratchFile });
    expect(scratchAdded.markdown).toContain("[note.txt](/files/");

    for (const options of [
      { startedIn: own, tempFolders },
      { startedIn: "/", roots: [own], tempFolders },
    ]) {
      const agent = await connect(options);
      const { markdown } = await agent.use("add_file", { path: ELSEWHERE });
      expect(markdown).toContain(`[${basename(ELSEWHERE)}](/files/`);
    }
    // A home folder has everything in it, so it says nothing about the work of an agent
    vi.stubEnv("HOME", own);
    vi.stubEnv("USERPROFILE", own);
    for (const options of [
      { startedIn: own, tempFolders },
      { startedIn: "/", roots: [dirname(own)], tempFolders },
    ]) {
      const agent = await connect(options);
      expect(await agent.fail("add_file", { path: ELSEWHERE })).toContain("copy it there first");
    }
  });

  it("says what is wrong with a path or an address", async () => {
    const agent = await connect();
    mkdirSync(join(dir, "Photos"));
    writeFileSync(join(dir, "Empty.txt"), "");
    writeFileSync(join(dir, "Film.mov"), Buffer.alloc(MAX_FILE_BYTES + 1));
    for (const [path, problem] of [
      ["plan.png", "Give the whole path, from the root folder on."],
      [join(dir, "plan.png"), `There is no file at ${join(dir, "plan.png")}.`],
      [join(dir, "Photos"), `There is no file at ${join(dir, "Photos")}.`],
      [join(dir, "Empty.txt"), "“Empty.txt” is empty."],
      [join(dir, "Film.mov"), "“Film.mov” is too large. Files can have up to 50 MB."],
    ] as const) {
      expect(await agent.fail("add_file", { path })).toBe(`Error: ${problem}`);
    }
    expect(await agent.fail("get_file", { address: "/api/items" })).toBe(
      "Error: This isn't the address of a file. Take the whole one from the text.",
    );
  });

  it("blocks B4Work data dirs, B4Work temp prefixes, credential dirs, and system roots regardless of startedIn/roots", async () => {
    const fakeHome = join(dir, "fake-home");
    const sshDir = join(fakeHome, ".ssh");
    const awsDir = join(fakeHome, ".aws");
    const ghConfigDir = join(fakeHome, ".config", "gh");
    const usualB4WorkDir = join(fakeHome, ".b4work");
    const customDataDir = join(dir, "data");
    const workDir = join(dir, "workspace");
    for (const folder of [sshDir, awsDir, ghConfigDir, usualB4WorkDir, customDataDir, workDir]) {
      mkdirSync(folder, { recursive: true });
    }

    const sshKey = join(sshDir, "id_ed25519");
    const awsCreds = join(awsDir, "credentials");
    const ghHosts = join(ghConfigDir, "hosts.yml");
    const usualToken = join(usualB4WorkDir, "daemon.token");
    const customToken = join(customDataDir, "daemon.token");
    const storedAttachment = join(core.filesDir ?? join(customDataDir, "files"), "secret.txt");
    mkdirSync(dirname(storedAttachment), { recursive: true });
    const allowedWorkFile = join(workDir, "diagram.txt");

    writeFileSync(sshKey, "PRIVATE KEY");
    writeFileSync(awsCreds, "aws_secret_access_key=xxx");
    writeFileSync(ghHosts, "oauth_token: gho_fake");
    writeFileSync(usualToken, "b4w_usual_token");
    writeFileSync(customToken, "b4w_custom_token");
    writeFileSync(storedAttachment, "closed-space attachment");
    writeFileSync(allowedWorkFile, "safe workspace content");

    // B4Work internal temp dirs inside os.tmpdir() must be blocked even though tmpdir() is allowed
    const restoreTmp = mkdtempSync(join(tmpdir(), "b4work-restore-"));
    const verifyTmp = mkdtempSync(join(tmpdir(), "b4work-verify-"));
    const ghDlTmp = mkdtempSync(join(tmpdir(), "b4work-gh-dl-"));
    cleanups.push(
      () => rmSync(restoreTmp, { recursive: true, force: true }),
      () => rmSync(verifyTmp, { recursive: true, force: true }),
      () => rmSync(ghDlTmp, { recursive: true, force: true }),
    );
    const restoreDb = join(restoreTmp, "state.sqlite");
    const verifyDb = join(verifyTmp, "backup.sqlite");
    const ghDlArchive = join(ghDlTmp, "release.tar.gz");
    writeFileSync(restoreDb, "restore db bytes");
    writeFileSync(verifyDb, "verify db bytes");
    writeFileSync(ghDlArchive, "download bytes");

    // Legitimate user temp file inside os.tmpdir() remains allowed
    const userTmpDir = mkdtempSync(join(tmpdir(), "agent-scratch-"));
    cleanups.push(() => rmSync(userTmpDir, { recursive: true, force: true }));
    const userTmpFile = join(userTmpDir, "output.txt");
    writeFileSync(userTmpFile, "hello from tmp");

    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("USERPROFILE", fakeHome);

    // Even if a client claims sensitive directories or OS roots via startedIn or listRoots()!
    const roots = [
      workDir,
      sshDir,
      awsDir,
      ghConfigDir,
      usualB4WorkDir,
      customDataDir,
      restoreTmp,
      ...(process.platform !== "win32" ? ["/etc", "/var", "/private/etc", "/private/var"] : []),
    ];
    const agent = await connect({
      startedIn: customDataDir,
      roots,
      dataDir: customDataDir,
      filesDir: core.filesDir,
    });

    for (const blockedPath of [
      sshKey,
      join(sshDir, "nonexistent-key"),
      awsCreds,
      ghHosts,
      usualToken,
      customToken,
      storedAttachment,
      restoreDb,
      verifyDb,
      ghDlArchive,
    ]) {
      expect(await agent.fail("add_file", { path: blockedPath }), blockedPath).toContain(
        "protected folder",
      );
    }

    if (process.platform !== "win32") {
      // Symlinks inside allowed workDir pointing to protected targets are also blocked
      const linkToSsh = join(workDir, "ssh-link.txt");
      const linkToRestore = join(workDir, "restore-link.txt");
      const linkToData = join(workDir, "token-link.txt");
      symlinkSync(sshKey, linkToSsh);
      symlinkSync(restoreDb, linkToRestore);
      symlinkSync(customToken, linkToData);
      for (const linkPath of [linkToSsh, linkToRestore, linkToData]) {
        expect(await agent.fail("add_file", { path: linkPath }), linkPath).toContain(
          "protected folder",
        );
      }

      // System roots (/etc, /private/etc, /var/log) are refused even when claimed in roots
      expect(await agent.fail("add_file", { path: "/etc/hosts" })).toContain("protected folder");
      expect(await agent.fail("add_file", { path: "/var/log/system.log" })).toContain(
        "protected folder",
      );
    }

    // Legitimate workspace and user tmp files still upload cleanly
    expect((await agent.use("add_file", { path: allowedWorkFile })).markdown).toContain(
      "[diagram.txt](/files/",
    );
    expect((await agent.use("add_file", { path: userTmpFile })).markdown).toContain(
      "[output.txt](/files/",
    );
  });

  it("opens upload targets with O_NOFOLLOW + fstat() + bounded descriptor reads", async () => {
    const regular = join(dir, "safe.txt");
    writeFileSync(regular, "hello world");
    expect((await readRegularFileNoFollow(regular, regular, 1024)).toString("utf8")).toBe(
      "hello world",
    );

    // Enforces size cap strictly via fstat() + bounded read
    await expect(readRegularFileNoFollow(regular, regular, 5)).rejects.toThrow(/too large/i);

    // Rejects directories cleanly via fstat().isFile()
    const subDir = join(dir, "sub");
    mkdirSync(subDir);
    await expect(readRegularFileNoFollow(subDir, subDir, 1024)).rejects.toThrow(
      `There is no file at ${subDir}.`,
    );

    if (process.platform !== "win32") {
      // Directly refuses symlinks at open() via O_NOFOLLOW (zero TOCTOU symlink-swap window)
      const sym = join(dir, "swapped-link.txt");
      symlinkSync(regular, sym);
      await expect(readRegularFileNoFollow(sym, sym, 1024)).rejects.toThrow(/symbolic link/i);

      // Unreadable file returns a friendly message instead of a raw OS syscall error
      if (process.getuid?.() !== 0) {
        const unreadable = join(dir, "no-read.txt");
        writeFileSync(unreadable, "secret");
        chmodSync(unreadable, 0o000);
        try {
          await expect(readRegularFileNoFollow(unreadable, unreadable, 1024)).rejects.toThrow(
            `Can't read the file at ${unreadable}.`,
          );
        } finally {
          chmodSync(unreadable, 0o600);
        }
      }
    }

    // Disappearing file between path check and open() returns the friendly missing-file message
    const vanished = join(dir, "vanished.txt");
    await expect(readRegularFileNoFollow(vanished, vanished, 1024)).rejects.toThrow(
      `There is no file at ${vanished}.`,
    );
  });

  it("ignores malformed or non-local file: URIs returned by MCP client listRoots()", async () => {
    const workDir = join(dir, "client-work");
    const tempDir = join(dir, "custom-temp");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(tempDir, { recursive: true });
    const notePath = join(workDir, "summary.txt");
    writeFileSync(notePath, "valid upload");

    const rawRoots = [
      { uri: "file://%zz/broken" },
      { uri: "file:" },
      { uri: "file://remote-host.invalid/share/work" },
      { uri: "file:///broken/%E0%A4%A" },
      { uri: "https://example.com/not-a-file" },
      { uri: pathToFileURL(workDir).href },
    ];

    // Direct findWorkFolders ignores malformed/non-local roots without crashing
    const fakeServer = {
      server: {
        getClientCapabilities: () => ({ roots: {} }),
        listRoots: async () => ({ roots: rawRoots }),
      },
    } as unknown as Parameters<typeof findWorkFolders>[0];
    const folders = await findWorkFolders(fakeServer, "/", [tempDir]);
    expect(folders.some((folder) => folder.endsWith("client-work"))).toBe(true);

    // End-to-end b4work_add_file succeeds with schema-valid but malformed/non-local file:// client roots
    const protocolRoots = [
      { uri: "file://%zz/broken" },
      { uri: "file://remote-host.invalid/share/work" },
      { uri: "file:///broken/%E0%A4%A" },
      { uri: pathToFileURL(workDir).href },
    ];
    const mcpServer = await createMcpServer(await openDataFile(core), {
      startedIn: "/",
      tempFolders: [tempDir],
    });
    const client = new Client(
      { name: "root-test", version: "1.0.0" },
      { capabilities: { roots: {} } },
    );
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: protocolRoots }));
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverEnd), client.connect(clientEnd)]);
    cleanups.push(() => client.close());

    const res = await client.callTool({ name: "b4work_add_file", arguments: { path: notePath } });
    expect(res.isError).not.toBe(true);
    const body = JSON.parse(((res.content as Array<{ text: string }>)[0]?.text ?? "{}") as string);
    expect(body.markdown).toContain("[summary.txt](/files/");
  });
});

describe("What a picture is", () => {
  /** Puts bytes together. A text stands for its letters. */
  const bytes = (...parts: Array<string | number[]>) =>
    Buffer.concat(
      parts.map((part) =>
        typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part),
      ),
    );
  const webp = (kind: string, data: number[]) =>
    bytes("RIFF", [0, 0, 0, 0], "WEBP", kind, [0, 0, 0, 0], data);

  it.each([
    ["image/png", png(1280, 800), 1280, 800],
    ["image/gif", bytes("GIF89a", [0x2c, 0x01, 0xc8, 0x00]), 300, 200],
    [
      "image/jpeg",
      bytes(
        [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0],
        [0xff, 0xff, 0xc4, 0, 3, 0],
        [0xff, 0xc2, 0, 17, 8, 0x01, 0xc8, 0x03, 0x20],
      ),
      800,
      456,
    ],
    ["image/webp", webp("VP8 ", [0, 0, 0, 0x9d, 1, 0x2a, 0x20, 0x03, 0xc8, 0x01]), 800, 456],
    ["image/webp", webp("VP8L", [0x2f, 0x1f, 0xc3, 0x71, 0x00]), 800, 456],
    ["image/webp", webp("VP8X", [0, 0, 0, 0, 0x1f, 0x03, 0, 0xc7, 0x01, 0]), 800, 456],
  ])("tells %s and its size from the first bytes", (type, content, width, height) => {
    expect(readPicture(content)).toEqual({ type, width, height });
    // A file that ends too early is no picture
    expect(readPicture(content.subarray(0, content.length - 1))).toBeNull();
  });

  it("goes by the content and not by the name", () => {
    expect(readPicture(Buffer.from("<svg></svg>"))).toBeNull();
    expect(readPicture(new Uint8Array())).toBeNull();
  });
});
