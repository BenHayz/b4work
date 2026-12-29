import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { T3Model } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeT3, startFakeT3 } from "../../../../tests/setup/fakeT3.mts";
import {
  createT3Code,
  readableAsArgument,
  type T3Code,
  type T3ProjectDetails,
  validateT3Model,
} from "../t3Code.ts";

const MODEL: T3Model = {
  provider: "claudeAgent",
  model: "claude-opus-5-5",
  options: [
    { id: "effort", value: "high" },
    { id: "fastMode", value: false },
  ],
};

describe("the command of T3 Code", () => {
  let folder: string;
  let app: FakeT3;
  let t3: T3Code;
  const opened: string[] = [];

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "b4work t3-"));
    app = await startFakeT3(folder);
    app.projects.push({
      id: "shop",
      title: "Shop",
      workspaceRoot: "/Users/alex/code/shop",
      versions: ["origin/HEAD", "HEAD"],
    });
    opened.length = 0;
    t3 = createT3Code({
      folders: ["/nowhere", folder],
      env: { ...process.env, B4WORK_TOKEN: "the user's", T3CODE_THREAD_ID: "mcp:own" },
      openAddress: async (address) => opened.push(address) < 2,
    });
  });
  afterEach(async () => {
    await app.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const start = async (project: Partial<T3ProjectDetails> = {}, title = "Fix the gate") => {
    const [found] = await t3.listProjects();
    if (!found) throw new Error("No project");
    const id = await t3.start({
      project: { ...found, ...project },
      title,
      model: MODEL,
      message: (hasOwnCopy) => (hasOwnCopy ? "Work\nin a copy" : "Work in the project"),
    });
    const chat = app.chats.find(({ threadId }) => threadId === id);
    if (!chat) throw new Error("No chat");
    return chat;
  };

  it("lists the projects", async () => {
    app.projects.push(
      {
        id: "blog",
        title: "Blog",
        workspaceRoot: "/Users/alex/code/blog",
        defaultModelSelection: { instanceId: "codex", model: "large" },
        defaultThreadEnvMode: "local",
        archivedAt: "2026-12-01T10:00:00.000Z",
      },
      { id: "old", title: "Old", workspaceRoot: "/old", deletedAt: "2026-12-01T10:00:00.000Z" },
    );
    expect(await t3.listProjects()).toEqual([
      {
        id: "shop",
        title: "Shop",
        folder: "/Users/alex/code/shop",
        isArchived: false,
        hasOwnModel: false,
        usesFolder: false,
      },
      {
        id: "blog",
        title: "Blog",
        folder: "/Users/alex/code/blog",
        isArchived: true,
        hasOwnModel: true,
        usesFolder: true,
      },
    ]);
    expect(app.calls.find(({ args }) => args[0] === "auth")?.args).toContain("orchestration:read");
  });

  it("starts an agent in a copy of the project", async () => {
    expect(await start()).toMatchObject({
      projectId: "shop",
      title: "Fix the gate",
      worktree: "origin/HEAD",
      model: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: MODEL.options },
      messages: [{ role: "user", text: "Work\nin a copy" }],
    });
    for (const { env } of app.calls) {
      expect(env).not.toHaveProperty("B4WORK_TOKEN");
      expect(env).not.toHaveProperty("T3CODE_THREAD_ID");
    }
  });

  it("starts from what the project has, or in the project itself", async () => {
    const [shop] = app.projects;
    if (!shop) throw new Error("No project");
    shop.versions = ["HEAD"];
    expect(await start()).toMatchObject({ worktree: "HEAD" });
    const inProject = { worktree: null, messages: [{ text: "Work in the project" }] };
    shop.versions = [];
    expect(await start()).toMatchObject(inProject);
    shop.versions = undefined;
    expect(await start()).toMatchObject(inProject);
    shop.versions = ["origin/HEAD"];
    expect(await start({ usesFolder: true })).toMatchObject(inProject);
    expect(app.chats).toHaveLength(4);
  });

  it("leaves a project its own model", async () => {
    const own = { instanceId: "codex", model: "large" };
    Object.assign(app.projects[0] ?? {}, { defaultModelSelection: own });
    expect((await start()).model).toEqual({ ...own, options: [] });
  });

  it("can't be told by a title to do something else", async () => {
    expect((await start({}, "--worktree\nof the shop")).title).toBe("worktree of the shop");
    expect((await start({}, "--")).title).toBe("B4Work");

    // Windows title sanitization strips all cmd.exe shell operators and delayed-expansion markers
    expect(readableAsArgument('Fix A & B | (C) > D < E ^ F !PATH! %TEMP% "ok"', true)).toBe(
      "Fix A B C D E F PATH TEMP ok",
    );
    expect(readableAsArgument('--- "&|!<>^()"', true)).toBe("B4Work");
    expect(readableAsArgument("Fix A & B (urgent)", false)).toBe("Fix A & B (urgent)");
  });

  it("strictly validates model provider, model name, and model options before starting T3 Code", async () => {
    const [found] = await t3.listProjects();
    if (!found) throw new Error("No project");
    const callsBefore = app.calls.length;

    const badModels: T3Model[] = [
      { ...MODEL, provider: "--worktree" },
      { ...MODEL, provider: "claude&calc" },
      { ...MODEL, provider: "claude!PATH!" },
      { ...MODEL, model: "opus|whoami" },
      { ...MODEL, model: "opus (fast)" },
      { ...MODEL, model: "-evil" },
      { ...MODEL, options: [{ id: "--worktree", value: "HEAD" }] },
      { ...MODEL, options: [{ id: "effort=high&calc", value: "high" }] },
      { ...MODEL, options: [{ id: "effort", value: "high & calc" }] },
      { ...MODEL, options: [{ id: "effort", value: "!COMSPEC!" }] },
      { ...MODEL, options: [{ id: "effort", value: 'high"foo' }] },
      { ...MODEL, options: [{ id: "effort", value: "high\n--worktree" }] },
    ];
    for (const badModel of badModels) {
      expect(() => validateT3Model(badModel), JSON.stringify(badModel)).toThrow();
      await expect(
        t3.start({
          project: found,
          title: "Fix the gate",
          model: badModel,
          message: () => "Work",
        }),
      ).rejects.toMatchObject({ reason: "refused" });
    }
    // None of the invalid models should ever spawn `t3`
    expect(app.calls).toHaveLength(callsBefore);

    // Valid provider/model names (including slashes, dots, colons, @) pass cleanly
    expect(() =>
      validateT3Model({
        provider: "openai-codex",
        model: "anthropic/claude-sonnet-4.5@2026:latest",
        options: [
          { id: "reasoning.effort", value: "high" },
          { id: "fastMode", value: false },
        ],
      }),
    ).not.toThrow();
  });

  it("sends a reply", async () => {
    const chat = app.addChat({ questions: 1 });
    await t3.send(chat.threadId, "Blue\n\n--now");
    expect(chat).toMatchObject({ questions: 0, messages: [{ text: "Blue\n\n--now" }] });
  });

  it("knows how a chat is doing", async () => {
    const chat = app.addChat({ status: "running" });
    const look = () => t3.look(chat.threadId);
    expect(await look()).toEqual({
      environmentId: app.environment,
      projectId: "shop",
      state: "working",
      wasStopped: false,
      lastMessage: null,
      error: null,
    });
    chat.questions = 1;
    expect(await look()).toMatchObject({ state: "needs_user" });
    Object.assign(chat, {
      questions: 0,
      status: "completed",
      messages: [
        { role: "user", text: "Work" },
        { role: "assistant", text: "I begin" },
        { role: "assistant", text: "\nAll done.\n" },
        { role: "system", text: "Compacted" },
      ],
    });
    expect(await look()).toMatchObject({ state: "stopped", lastMessage: "All done." });
    Object.assign(chat, { status: "interrupted" });
    expect(await look()).toMatchObject({ state: "stopped", wasStopped: true });
    Object.assign(chat, { status: "failed", error: "Out of credit" });
    expect(await look()).toMatchObject({ state: "stopped", error: "Out of credit" });
  });

  it("lists chats, and what they run with", async () => {
    app.addChat({ createdAt: "2026-12-20T10:00:00.000Z", createdBy: "agent" });
    const newest = app.addChat({
      createdAt: "2026-12-21T10:00:00.000Z",
      model: { ...MODEL, instanceId: "codex", options: [{ id: "steps", value: 3 }] },
    });
    const chats = await t3.listChats("shop");
    expect(chats).toEqual([
      {
        id: newest.threadId,
        projectId: "shop",
        title: "A chat",
        link: `https://app.t3.codes/threads/${app.environment}/${encodeURIComponent(newest.threadId)}`,
        environmentId: app.environment,
        model: "codex claude-opus-5-5",
        isByUser: true,
        status: "running",
        createdAt: "2026-12-21T10:00:00.000Z",
        updatedAt: null,
        willGoOn: false,
        waitingForInput: false,
        settled: false,
        settledAt: null,
        snoozed: false,
        isSubagent: false,
        pullRequests: [],
      },
      expect.objectContaining({ isByUser: false }),
    ]);
    expect(await t3.getModel(newest.threadId)).toEqual({
      provider: "codex",
      model: "claude-opus-5-5",
      options: [{ id: "steps", value: "3" }],
    });
  });

  it("reads pull requests, waiting state, settle, snooze, and subagent links from thread list", async () => {
    app.addChat({
      title: "Fix checkout",
      status: "idle",
      waitingForInput: true,
      settled: false,
      snoozed: true,
      parentThreadId: "mcp:parent-1",
      waitsFor: {
        pullRequests: [
          {
            url: "https://git.example.com/alex/shop/pulls/12",
            number: 12,
            repository: "alex/shop",
            state: "open",
            watching: false,
          },
        ],
      },
    });
    const [chat] = await t3.listChats("shop");
    expect(chat).toMatchObject({
      title: "Fix checkout",
      status: "idle",
      waitingForInput: true,
      settled: false,
      snoozed: true,
      isSubagent: true,
      pullRequests: [
        {
          url: "https://git.example.com/alex/shop/pulls/12",
          number: 12,
          repository: "alex/shop",
          state: "open",
          watching: false,
        },
      ],
    });
  });

  it("knows which chats go on by themselves", async () => {
    app.addChat({ waitsFor: { pullRequests: [{ watching: false }] } });
    app.addChat({ waitsFor: { pullRequests: [{ watching: true }] } });
    app.addChat({ waitsFor: { blockedOnThreadWait: true } });
    app.addChat({ waitsFor: { pendingBackgroundTasks: [{}] } });
    const chats = (await t3.listChats("shop")).reverse();
    expect(chats.map(({ willGoOn }) => willGoOn)).toEqual([false, true, true, true]);
  });

  it("opens a chat in the app", async () => {
    await t3.open("mcp:chat-1", app.environment);
    expect(opened).toEqual([`t3code://threads/${app.environment}/mcp%3Achat-1`]);
    await expect(t3.open("mcp:chat-1", app.environment)).rejects.toThrow(/couldn't open T3 Code/);
  });

  it("says why it didn't do something", async () => {
    const chat = app.addChat({ questions: 2 });
    await expect(t3.send(chat.threadId, "Blue")).rejects.toMatchObject({
      reason: "refused",
      message: "T3 Code said: Thread mcp:chat-1 is waiting on 2 questions. Answer them in T3 Code.",
    });
    const gone = { reason: "gone", message: "Its chat isn't in T3 Code anymore." };
    await expect(t3.send("mcp:chat-9", "Blue")).rejects.toMatchObject(gone);
    await expect(t3.look("mcp:chat-9")).rejects.toMatchObject(gone);
    const count = app.calls.length;
    await expect(t3.look("--help")).rejects.toMatchObject(gone);
    await expect(t3.look("mcp%3Achat-1")).rejects.toMatchObject(gone);
    expect(app.calls).toHaveLength(count);

    app.isOpen = false;
    const away = { reason: "away", message: "T3 Code isn't open. Open it, and try again." };
    await expect(t3.listProjects()).rejects.toMatchObject(away);
    await expect(t3.send(chat.threadId, "Blue")).rejects.toMatchObject(away);
  });

  it("says so when it isn't clear what has happened", async () => {
    const chat = app.addChat({});
    app.trouble = "unreadable";
    await t3.send(chat.threadId, "Blue"); // What it says doesn't matter, only that it did it
    expect(chat.messages).toHaveLength(1);
    const unreadable = "B4Work doesn't understand this version of T3 Code.";
    const unclear = { reason: "unclear", message: unreadable };
    await expect(t3.look(chat.threadId)).rejects.toMatchObject(unclear);
    await expect(t3.listProjects()).rejects.toMatchObject(unclear);

    app.trouble = null;
    const [project] = await t3.listProjects();
    if (!project) throw new Error("No project");
    app.trouble = "unreadable";
    const begin = t3.start({ project, title: "Fix it", model: MODEL, message: () => "Work" });
    await expect(begin).rejects.toMatchObject({
      reason: "unclear",
      message: `${unreadable} Look there if the agent has started, before you start another one.`,
    });
    expect(app.chats).toHaveLength(2);
  });

  // There, nobody can tell a program that was stopped from one that failed
  it.skipIf(process.platform === "win32")(
    "tells a killed command apart from a timeout",
    async () => {
      const chat = app.addChat({});
      app.trouble = "killed";
      await expect(t3.send(chat.threadId, "Blue")).rejects.toMatchObject({
        reason: "unclear",
        message: "The command of T3 Code stopped unexpectedly before it answered.",
      });
    },
  );

  it("isn't on every computer", async () => {
    expect(t3.isInstalled()).toBe(true);
    const place = { folders: ["/nowhere"], env: process.env, openAddress: async () => true };
    const none = createT3Code(place);
    expect(none.isInstalled()).toBe(false);
    await expect(none.look("mcp:chat-1")).rejects.toMatchObject({
      reason: "away",
      message: "B4Work can't find T3 Code on this computer.",
    });

    // Or it's one that can't run here
    const program = process.platform === "win32" ? "t3.exe" : "t3";
    const broken = join(folder, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, program), "#!/nowhere/sh\n", { mode: 0o755 });
    const cannotRun = createT3Code({ ...place, folders: [broken] });
    await expect(cannotRun.look("mcp:chat-1")).rejects.toMatchObject({
      reason: "refused",
      message: expect.stringMatching(/^The command of T3 Code didn't start: ./),
    });
  });
});
