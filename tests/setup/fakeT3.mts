import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { parseArgs } from "node:util";

// Stands in for T3 Code, so that no test starts a real agent. Its command and its app say what those
// of T3 Code 0.1.17 say, as far as B4Work uses them.

export interface FakeProject {
  id: string;
  title: string;
  workspaceRoot: string;
  /** The versions in its Git repository that a copy can start from. Without them it has none. */
  versions?: string[];
  defaultModelSelection?: { instanceId: string; model: string };
  defaultThreadEnvMode?: "local" | "worktree";
  archivedAt?: string;
  deletedAt?: string;
}

export interface FakeChat {
  threadId: string;
  projectId: string;
  title: string;
  /** The version that its copy of the project started from. Null when it works in the project. */
  worktree: string | null;
  createdBy: string;
  createdAt: string;
  model: { instanceId: string; model: string; options: Array<{ id: string; value: unknown }> };
  status: string;
  /** Questions of the agent that wait in the app. */
  questions: number;
  messages: Array<{ role: "user" | "assistant" | "system"; text: string }>;
  error: string | null;
  waitingForInput?: boolean;
  settled?: boolean;
  settledAt?: string | null;
  snoozed?: boolean;
  parentThreadId?: string | null;
  /** What it waits for before it goes on by itself. */
  waitsFor: {
    blockedOnThreadWait?: boolean;
    pendingBackgroundTasks?: unknown[];
    pullRequests?: unknown[];
  };
}

export type FakeT3 = Awaited<ReturnType<typeof startFakeT3>>;

const ENVIRONMENT = "0f6a3c1e-computer";
const PASS = "pass-to-read";

/** Puts a program called `t3` into the folder, and starts the app behind it. */
export async function startFakeT3(folder: string) {
  const projects: FakeProject[] = [];
  const chats: FakeChat[] = [];
  const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
  const app = {
    environment: ENVIRONMENT,
    isOpen: true,
    /** What goes wrong with its command after it did what it should. */
    trouble: null as "unreadable" | "killed" | null,
    projects,
    /** The oldest first. */
    chats,
    /** All that its command was used for. */
    calls,
    addChat(chat: Partial<FakeChat>): FakeChat {
      const added: FakeChat = {
        threadId: `mcp:chat-${chats.length + 1}`,
        projectId: projects[0]?.id ?? "",
        title: "A chat",
        worktree: null,
        createdBy: "user",
        createdAt: new Date(Date.now() + chats.length).toISOString(),
        model: { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] },
        status: "running",
        questions: 0,
        messages: [],
        error: null,
        waitsFor: {},
        ...chat,
      };
      chats.push(added);
      return added;
    },
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };

  const findProject = (id: string) => {
    const project = projects.find((one) => one.id === id && !one.deletedAt);
    if (project) return project;
    throw new Refusal(
      `No T3 Code project matches '${id}'. Pass a project id or a path inside a project.`,
    );
  };
  const findChat = (id: string, refusal: string) => {
    const chat = chats.find(({ threadId }) => threadId === id);
    if (chat) return chat;
    throw new Refusal(
      `${refusal} Thread ids belong to one environment: for a thread on a linked one, find it with \`t3_environment_links\` and pass its \`environmentId\` to a tool that takes one.`,
    );
  };

  function start(
    projectId: string,
    message: string,
    chosen: Record<string, string | undefined>,
    options: string[],
  ) {
    const project = findProject(projectId);
    const { title = "", provider, model, worktree = null } = chosen;
    const place = `project "${project.title}" (${project.workspaceRoot})`;
    if (worktree !== null && !project.versions) {
      throw new Refusal(
        `P${place.slice(1)} is not a Git repository. No thread was created. Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`,
      );
    }
    if (worktree !== null && !project.versions?.includes(worktree)) {
      throw new Refusal(
        `Base ref "${worktree}" does not resolve to a commit in ${place}. No thread was created. Pass a branch, tag, or commit that exists there; no remote of the project has it either.`,
      );
    }
    if (!(provider && model) && !project.defaultModelSelection) {
      throw new Refusal(
        "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
      );
    }
    const chat = app.addChat({
      projectId,
      title,
      worktree,
      messages: [{ role: "user", text: message }],
      model: {
        ...(project.defaultModelSelection ?? { instanceId: "", model: "" }),
        ...(provider && model ? { instanceId: provider, model } : {}),
        options: options.map((option) => {
          const [id = "", value = ""] = option.split("=");
          return { id, value: value === "true" || value === "false" ? value === "true" : value };
        }),
      },
    });
    return { threadId: chat.threadId, projectId, runId: "run-1" };
  }

  function send(chat: FakeChat, text: string) {
    if (chat.questions > 1) {
      throw new Refusal(
        `Thread ${chat.threadId} is waiting on ${chat.questions} questions. Answer them in T3 Code.`,
      );
    }
    Object.assign(chat, { questions: 0, status: "running" });
    chat.messages.push({ role: "user", text });
    return { threadId: chat.threadId, runId: "run-2", status: "queued", delivery: "queued" };
  }

  const describe = (chat: FakeChat) => ({
    threadId: chat.threadId,
    projectId: chat.projectId,
    title: chat.title,
    link: `https://app.t3.codes/threads/${ENVIRONMENT}/${encodeURIComponent(chat.threadId)}`,
    createdBy: chat.createdBy,
    createdAt: chat.createdAt,
    status: chat.questions > 0 ? "waiting" : chat.status,
    providerInstanceId: chat.model.instanceId,
    model: chat.model.model,
    pendingRequestCount: chat.questions,
  });

  function answer(args: string[], input: string): unknown {
    if (!app.isOpen)
      throw new Refusal("No running T3 Code server uses /home/.t3. Start T3 Code, then retry.");
    const text = { type: "string" } as const;
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        title: text,
        provider: text,
        model: text,
        option: { ...text, multiple: true },
        worktree: text,
        project: text,
        messages: text,
        scope: text,
        ttl: text,
        label: text,
      },
    });
    if (!values.json) throw new Refusal("B4Work should ask for JSON");
    const { option = [], json: _json, ...chosen } = values;
    const [group, verb, id = ""] = positionals;
    switch (`${group} ${verb}`) {
      case "mcp url":
        return { url: address() };
      case "auth session":
        return { sessionId: "1", token: PASS };
      case "thread start":
        return start(id, input, chosen, option);
      case "thread send":
        return send(findChat(id, "The thread was not found."), input);
      case "thread show": {
        const chat = findChat(id, `Thread ${id} is no longer available.`);
        const messages = chat.messages.slice(-Number(chosen.messages));
        return { thread: describe(chat), messages, error: chat.error };
      }
      case "thread list": {
        const { id: projectId } = findProject(chosen.project ?? "");
        const own = chats.filter((chat) => chat.projectId === projectId);
        return own.reverse().map((chat) => ({
          ...describe(chat),
          waitingForInput: Boolean(chat.waitingForInput || chat.questions > 0),
          settled: Boolean(chat.settled),
          settledAt: chat.settledAt ?? null,
          snoozed: Boolean(chat.snoozed),
          parentThreadId: chat.parentThreadId ?? null,
          blockedOnThreadWait: false,
          pendingBackgroundTasks: [],
          pullRequests: [],
          ...chat.waitsFor,
        }));
      }
      case "thread configure":
        return findChat(id, "The thread was not found.").model;
      default:
        throw new Refusal(`Unknown command: ${positionals.join(" ")}`);
    }
  }

  const server = createServer(async (req, res) => {
    if (req.url === "/api/projects") {
      const isAllowed = req.headers.authorization === `Bearer ${PASS}`;
      res.writeHead(isAllowed ? 200 : 401, { "Content-Type": "application/json" });
      const listed = projects.map(({ versions, ...project }) => ({
        defaultModelSelection: null,
        defaultThreadEnvMode: null,
        archivedAt: null,
        deletedAt: null,
        ...project,
      }));
      res.end(JSON.stringify(isAllowed ? { projects: listed } : { error: "unauthorized" }));
      return;
    }
    const { args, input, env } = (await json(req)) as {
      args: string[];
      input: string;
      env: Record<string, string>;
    };
    calls.push({ args, env });
    let reply: { answer: string; error: string };
    try {
      reply = { answer: JSON.stringify(answer(args, input)), error: "" };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      reply = { answer: "", error: err.message };
    }
    if (app.trouble === "unreadable") reply.answer = `There is a new version.\n${reply.answer}`;
    res.end(JSON.stringify({ ...reply, isKilled: app.trouble === "killed" }));
  });
  const address = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  addProgram(folder, address());
  return app;
}

/** What T3 Code says when it doesn't do something. */
class Refusal extends Error {}

function addProgram(folder: string, url: string): void {
  mkdirSync(folder, { recursive: true });
  const script = join(folder, "t3.mjs");
  writeFileSync(
    script,
    `import { text } from "node:stream/consumers";
const request = { args: process.argv.slice(2), input: await text(process.stdin), env: process.env };
const response = await fetch(${JSON.stringify(url)}, { method: "POST", body: JSON.stringify(request) });
const { answer, error, isKilled } = await response.json();
if (isKilled) process.kill(process.pid, "SIGKILL");
console.error(error || "A remark that isn't part of the answer");
if (error) process.exitCode = 1;
else console.log(answer);
`,
  );
  const isWindows = process.platform === "win32";
  const program = join(folder, isWindows ? "t3.cmd" : "t3");
  writeFileSync(
    program,
    isWindows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  chmodSync(program, 0o755);
}
