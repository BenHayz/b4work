import { vi } from "vitest";
import { resetDaemonReachabilityForTests } from "../lib/api.ts";

// Loaded by path, because the app itself must not depend on them
const CORE = "../../../../packages/core/src/index.ts";
const SERVER = "../../../server/src/app.ts";
const T3_WORK = "../../../server/src/t3Work.ts";
const UPDATES = "../../../server/src/updates.ts";
const FAKE_T3 = "../../../server/src/__tests__/t3InMemory.ts";
const FS = "node:fs";
const OS = "node:os";
const ZLIB = "node:zlib";
const BUFFER = "node:buffer";

const ADDRESS = "127.0.0.1:4310";
const TOKENS = {
  authToken: "token-of-the-user-0123456789",
  agentToken: "token-of-agents-0123456789",
};

/** What the tests need of the stand-in for T3 Code. */
interface FakeT3 {
  isInstalled: boolean;
  isOpen: boolean;
  /** What it says instead of taking a message. */
  refusal: string | null;
  /** What it does before it answers. */
  meanwhile: () => Promise<void>;
  addProject: (id: string, title: string, more?: { isArchived: boolean }) => void;
  projects: unknown[];
  /** Something that the user talked about before, which says what model they like. */
  addPastChat: (
    id: string,
    model: string,
    more?: {
      projectId?: string;
      title?: string;
      status?: string;
      waitingForInput?: boolean;
      settled?: boolean;
      settledAt?: string | null;
      snoozed?: boolean;
      isSubagent?: boolean;
      pullRequests?: Array<{
        url: string;
        number: number | null;
        repository: string | null;
        state: "open" | "merged" | "closed" | null;
        watching: boolean;
      }>;
    },
  ) => void;
  started: Array<{ project: string; title: string; message: string }>;
  sent: Array<{ chatId: string; message: string }>;
  /** The chats that it has shown to the user. */
  opened: string[];
}

export interface RealServer {
  /** Sends a request the way an agent does, or the one in a chat of T3 Code. */
  asAgent: (
    name: string,
    method: string,
    path: string,
    body?: unknown,
    chatId?: string,
  ) => Promise<unknown>;
  /** The T3 Code on the computer. People have to switch it on in the settings before it matters. */
  t3: FakeT3;
  /** Holds back answers with one click for this long. Otherwise the agent gets them at once. */
  letUndoFor: (ms: number) => void;
  /** Answers some requests in place of the server, such as "PATCH /api/pages/123". */
  answerInstead: ((request: string) => Response | undefined | Promise<Response | undefined>) | null;
  /** Sets the fake GitHub Releases response for update checks (offline). */
  setLatestRelease: (result: unknown) => void;
  /** Configures offline 1-click update download/install hooks for About tests. */
  configureUpdateInstall: (options: {
    downloadTarball?: (params: {
      repository: string;
      tag: string;
      onProgress: (percent: number | null) => void;
    }) => Promise<Uint8Array>;
    launchInstaller?: (params: {
      releaseDir: string;
      stagingDir: string;
      statusFilePath: string;
      dataDir: string;
      fromVersion: string;
      targetVersion: string;
    }) => Promise<void> | void;
  }) => void;
  /** Builds a minimal valid b4work.tgz buffer for the given version (for offline update tests). */
  makeReleaseTarball: (version: string) => Promise<Uint8Array>;
  /** Does something as if it had been noon of another day. */
  onDay: <Result>(dateKey: string, run: () => Promise<Result>) => Promise<Result>;
  /** Runs the scheduled silent-agent check against the real core. */
  returnSilentAgentItems: () => number;
  /** Inserts an incoming email comment directly in core (which can exceed the 4,000-char UI limit). */
  addEmailComment: (itemId: string, body: string) => void;
  /** Sets the configured Markdown folder path for testing UI notices. */
  setVaultMirrorDir: (dir: string | null) => void;
  /** Quickly creates many items (optionally completed on a given ISO timestamp) in one transaction. */
  seedItems: (
    spaceId: string,
    items: ReadonlyArray<{
      title: string;
      statusId?: string;
      priority?: "none" | "low" | "medium" | "high" | "urgent";
      dueAt?: string;
      completedAt?: string;
    }>,
  ) => string[];
  /** Waits for what is still on its way, and gives the network back. */
  stop: () => Promise<void>;
}

/** Starts the real server with an empty database. Until it stops, it gets what the app sends. */
export async function startServer(): Promise<RealServer> {
  const { B4WorkCore } = await import(/* @vite-ignore */ CORE);
  const { createApp } = await import(/* @vite-ignore */ SERVER);
  const { createT3Work } = await import(/* @vite-ignore */ T3_WORK);
  const { createUpdateChecker } = await import(/* @vite-ignore */ UPDATES);
  const { createFakeT3 } = await import(/* @vite-ignore */ FAKE_T3);
  const { mkdtempSync, rmSync } = await import(/* @vite-ignore */ FS);
  const { tmpdir } = await import(/* @vite-ignore */ OS);
  const { gzipSync } = await import(/* @vite-ignore */ ZLIB);
  const { Buffer } = await import(/* @vite-ignore */ BUFFER);
  const filesDir = mkdtempSync(`${tmpdir()}/b4work-files-`);
  const updateDataDir = mkdtempSync(`${tmpdir()}/b4work-updates-`);
  let otherDay: string | null = null;
  let nextRelease: unknown = { kind: "not_found" };
  let customDownloader:
    | ((params: {
        repository: string;
        tag: string;
        onProgress: (percent: number | null) => void;
      }) => Promise<Uint8Array>)
    | null = null;
  let customLauncher:
    | ((params: {
        releaseDir: string;
        stagingDir: string;
        statusFilePath: string;
        dataDir: string;
        fromVersion: string;
        targetVersion: string;
      }) => Promise<void> | void)
    | null = null;

  function makeTarGz(version: string): Uint8Array {
    const entries: Array<{ name: string; content: string; mode?: number }> = [
      {
        name: "package/package.json",
        content: JSON.stringify({ name: "b4work", version, type: "module" }),
      },
      { name: "package/b4work.mjs", content: "#!/usr/bin/env node\n", mode: 0o755 },
      { name: "package/lib/cli.js", content: "export {};\n" },
      { name: "package/web/index.html", content: "<!doctype html><html></html>\n" },
    ];
    const blocks: Uint8Array[] = [];
    for (const entry of entries) {
      const data = Buffer.from(entry.content, "utf8");
      const header = Buffer.alloc(512, 0);
      header.write(entry.name, 0, "utf8");
      header.write(`${(entry.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, "ascii");
      header.write("0000000\0", 108, "ascii");
      header.write("0000000\0", 116, "ascii");
      header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
      header.write("00000000000\0", 136, "ascii");
      header.fill(0x20, 148, 156);
      header.write("0", 156, 1, "ascii");
      header.write("ustar\0", 257, "ascii");
      header.write("00", 263, "ascii");
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
      blocks.push(header, data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
    blocks.push(Buffer.alloc(1024, 0));
    return gzipSync(Buffer.concat(blocks));
  }

  const clock = () => (otherDay ? new Date(`${otherDay}T12:00:00`) : new Date());
  const core = new B4WorkCore(":memory:", { filesDir, clock });
  const fake = createFakeT3();
  const t3Options = { t3: fake.t3, undoMs: 0 };
  const t3Work = createT3Work(core, t3Options);
  const updateChecker = createUpdateChecker(core, {
    dataDir: updateDataDir,
    defaultRepository: { repository: "example/b4work", source: "package" },
    selfInstallSupport: { supported: true, reason: null },
    fetchLatestRelease: async () => nextRelease,
    downloadReleaseTarball: async (params: {
      repository: string;
      tag: string;
      onProgress: (percent: number | null) => void;
    }) => {
      if (customDownloader) return customDownloader(params);
      params.onProgress(60);
      params.onProgress(100);
      return makeTarGz(params.tag.replace(/^v/, ""));
    },
    launchInstaller: async (params: {
      releaseDir: string;
      stagingDir: string;
      statusFilePath: string;
      dataDir: string;
      fromVersion: string;
      targetVersion: string;
    }) => {
      await customLauncher?.(params);
    },
  });
  const app = createApp(core, { ...TOKENS, t3Work, updateChecker });
  let running = 0;

  const send = async (path: string, token: string, init: RequestInit): Promise<Response> =>
    app.request(`http://${ADDRESS}${path}`, {
      ...init,
      // The files of the pretend browser are not files for Node
      body: init.body instanceof Blob ? await init.body.arrayBuffer() : init.body,
      headers: { host: ADDRESS, authorization: `Bearer ${token}`, ...init.headers },
    });

  const server: RealServer = {
    asAgent: async (name, method, path, body, chatId) => {
      const response = await send(path, TOKENS.agentToken, {
        method,
        headers: {
          "content-type": "application/json",
          "x-b4work-actor-id": name,
          ...(chatId && { "x-b4work-thread-id": `t3:${chatId}` }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`${method} ${path}: ${await response.text()}`);
      return response.json();
    },
    t3: fake.app,
    letUndoFor: (ms) => {
      t3Options.undoMs = ms;
    },
    answerInstead: null,
    setLatestRelease: (result) => {
      nextRelease = result;
    },
    configureUpdateInstall: (options) => {
      customDownloader = options.downloadTarball ?? null;
      customLauncher = options.launchInstaller ?? null;
    },
    makeReleaseTarball: async (version) => makeTarGz(version),
    onDay: async (dateKey, run) => {
      otherDay = dateKey;
      try {
        return await run();
      } finally {
        otherDay = null;
      }
    },
    returnSilentAgentItems: () => core.returnSilentAgentItems().length,
    addEmailComment: (itemId, body) => {
      core.createItemComment(
        { itemId, body, kind: "note" },
        { actor: { type: "system", id: "email" } },
      );
    },
    setVaultMirrorDir: (dir) => {
      core.setVaultMirrorDir(dir);
    },
    seedItems: (spaceId, items) => {
      const ids: string[] = [];
      for (const entry of items) {
        const created = core.createItem({
          spaceId,
          title: entry.title,
          ...(entry.statusId ? { statusId: entry.statusId } : {}),
          ...(entry.priority ? { priority: entry.priority } : {}),
          ...(entry.dueAt ? { dueAt: entry.dueAt } : {}),
        });
        if (entry.completedAt) {
          core.updateItem(created.id, { completedAt: entry.completedAt });
        }
        ids.push(created.id);
      }
      return ids;
    },
    stop: async () => {
      do await new Promise((resolve) => setTimeout(resolve, 5));
      while (running > 0);
      vi.unstubAllGlobals();
      resetDaemonReachabilityForTests();
      t3Work.stop();
      core.close();
      rmSync(filesDir, { recursive: true, force: true });
      rmSync(updateDataDir, { recursive: true, force: true });
    },
  };
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    running += 1;
    try {
      const answer = await server.answerInstead?.(`${init.method ?? "GET"} ${path}`);
      return answer ?? (await send(path, TOKENS.authToken, init));
    } finally {
      running -= 1;
    }
  });
  return server;
}
