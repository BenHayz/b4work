import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { T3Model, T3Project } from "@b4work/contracts";
import { B4WorkError } from "@b4work/core";
import { z } from "zod";
import { findProgram, openAddress, PROGRAM_FOLDERS, runProgram } from "./programs.ts";

// T3 Code is an app for AI agents on this computer. B4Work talks to it through its command, t3,
// which works while the app is open.

const MINUTE_MS = 60_000;
/** The longest that an answer takes. To start a chat, it makes a copy of the code first. */
const ANSWER_MS = MINUTE_MS;
const START_MS = 5 * MINUTE_MS;

/** Why T3 Code didn't do something. */
export class T3Error extends B4WorkError {
  /**
   * `away` when it isn't open, so nothing has happened. `unclear` when it didn't say what has
   * happened. `gone` when it doesn't have the chat. `refused` when it said no, or couldn't start.
   */
  readonly reason: "away" | "unclear" | "gone" | "refused";

  constructor(reason: T3Error["reason"], message: string) {
    super("CONFLICT", message);
    this.reason = reason;
  }
}

/** A project, with what it says about its chats. */
export interface T3ProjectDetails extends T3Project {
  hasOwnModel: boolean;
  /** Whether the user wants chats to work in the folder itself, rather than in a copy of it. */
  usesFolder: boolean;
}

export interface T3Chat {
  environmentId: string | null;
  projectId: string;
  state: "working" | "needs_user" | "stopped";
  /** Whether someone stopped it, rather than it having come to its end. */
  wasStopped: boolean;
  /** What the agent said last. */
  lastMessage: string | null;
  error: string | null;
}

export interface T3PullRequest {
  url: string;
  number: number | null;
  repository: string | null;
  state: "open" | "merged" | "closed" | null;
  watching: boolean;
}

/** A chat in a list. */
export interface T3ChatSummary {
  id: string;
  projectId: string;
  title: string;
  link: string;
  environmentId: string | null;
  model: string;
  isByUser: boolean;
  status: string;
  createdAt: string;
  updatedAt: string | null;
  /** Whether it goes on by itself, once something that it waits for is done. */
  willGoOn: boolean;
  /** Whether it is paused waiting for the user's input or approval. */
  waitingForInput: boolean;
  settled: boolean;
  settledAt: string | null;
  snoozed: boolean;
  isSubagent: boolean;
  pullRequests: T3PullRequest[];
}

const WORKING = new Set(["preparing", "queued", "starting", "running"]);
const STOPPED_BY_SOMEONE = new Set(["interrupted", "cancelled"]);

const ProjectsSchema = z.object({
  projects: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      workspaceRoot: z.string(),
      defaultModelSelection: z.unknown(),
      defaultThreadEnvMode: z.string().nullish(),
      archivedAt: z.string().nullish(),
      deletedAt: z.string().nullish(),
    }),
  ),
});

const PullRequestSchema = z.object({
  url: z.string().optional(),
  number: z.number().int().positive().nullish(),
  repository: z.string().nullish(),
  state: z.enum(["open", "merged", "closed"]).nullish(),
  watching: z.boolean().optional(),
});

const ChatListSchema = z.array(
  z.object({
    threadId: z.string(),
    projectId: z.string().optional(),
    title: z.string().optional(),
    link: z.string(),
    status: z.string().optional(),
    providerInstanceId: z.string(),
    model: z.string(),
    createdBy: z.string(),
    createdAt: z.string(),
    updatedAt: z.string().nullish(),
    blockedOnThreadWait: z.boolean().optional(),
    pendingBackgroundTasks: z.array(z.unknown()).optional(),
    waitingForInput: z.boolean().optional(),
    settled: z.boolean().optional(),
    settledAt: z.string().nullish(),
    snoozed: z.boolean().optional(),
    parentThreadId: z.string().nullish(),
    pullRequests: z.array(PullRequestSchema).optional(),
  }),
);

const ShownChatSchema = z.object({
  thread: z.object({
    projectId: z.string(),
    link: z.string(),
    status: z.string(),
    pendingRequestCount: z.number().optional(),
  }),
  messages: z.array(z.object({ role: z.string(), text: z.string() })),
  error: z.string().nullish(),
});

const ModelSchema = z.object({
  instanceId: z.string(),
  model: z.string(),
  options: z
    .array(z.object({ id: z.string(), value: z.union([z.string(), z.boolean(), z.number()]) }))
    .optional(),
});

/** Agents send the id of their chat along, so it must not read as an option to the command. */
const CHAT_ID = /^[A-Za-z0-9][\w:.-]*$/;
/** Strict allowlists for model arguments so they can never act as CLI flags or shell metacharacters. */
const T3_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,99}$/;
const T3_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,199}$/;
const T3_OPTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const T3_OPTION_VALUE_RE = /^[A-Za-z0-9_.:/@+-]{1,200}$/;

export function validateT3Model(model: T3Model): void {
  if (!T3_PROVIDER_RE.test(model.provider)) {
    throw new T3Error("refused", `Invalid T3 Code model provider: ${model.provider}`);
  }
  if (!T3_MODEL_RE.test(model.model)) {
    throw new T3Error("refused", `Invalid T3 Code model name: ${model.model}`);
  }
  for (const option of model.options) {
    if (!T3_OPTION_ID_RE.test(option.id)) {
      throw new T3Error("refused", `Invalid T3 Code model option: ${option.id}`);
    }
    if (typeof option.value === "string" && !T3_OPTION_VALUE_RE.test(option.value)) {
      throw new T3Error("refused", `Invalid value for T3 Code model option "${option.id}".`);
    }
  }
}

const thisComputer = {
  /** Where to look for its command. */
  folders: [...PROGRAM_FOLDERS, join(homedir(), ".t3/bin")] as readonly string[],
  env: process.env,
  openAddress,
};

/** The T3 Code on this computer, or one that a test brings along. */
export function createT3Code(place: typeof thisComputer = thisComputer) {
  const find = () => findProgram("t3", place.folders);
  // The token makes a caller the user, and with the id of a chat T3 Code takes them for its agent
  const { B4WORK_TOKEN: _userToken, T3CODE_THREAD_ID: _ownChat, ...others } = place.env;
  const env = { ...others, PATH: place.folders.join(delimiter) };

  /** Runs its command, and returns what that prints. */
  async function run(
    command: readonly string[],
    args: readonly string[] = [],
    input?: string,
    timeout = ANSWER_MS,
  ): Promise<string> {
    const program = find();
    if (!program) throw new T3Error("away", "B4Work can't find T3 Code on this computer.");
    const options = { env, timeout, input };
    const result = await runProgram(program, [...command, "--json", ...args], options);
    if (result.ok) return result.answer;
    if (!result.wasStopped) throw toError(result.exitCode, result.output);
    if (result.timedOut) {
      const minutes = timeout / MINUTE_MS;
      const limit = minutes === 1 ? "a minute" : `${minutes} minutes`;
      throw new T3Error("unclear", `T3 Code didn't answer within ${limit}.`);
    }
    throw new T3Error("unclear", "The command of T3 Code stopped unexpectedly before it answered.");
  }

  async function ask<T>(schema: z.ZodType<T>, ...command: Parameters<typeof run>): Promise<T> {
    const answer = await run(...command);
    try {
      return schema.parse(JSON.parse(answer));
    } catch {
      throw new T3Error("unclear", "B4Work doesn't understand this version of T3 Code.");
    }
  }

  function checkChatId(chatId: string): void {
    if (!CHAT_ID.test(chatId)) throw new T3Error("gone", GONE);
  }

  return {
    isInstalled: () => find() !== null,

    /** The command can't list them, so B4Work asks the app itself, with a pass for a minute. */
    async listProjects(): Promise<T3ProjectDetails[]> {
      const [{ url }, { token }] = await Promise.all([
        ask(z.object({ url: z.url() }), ["mcp", "url"]),
        ask(
          z.object({ token: z.string() }),
          ["auth", "session", "issue"],
          ["--scope", "orchestration:read", "--ttl", "1m", "--label", "B4Work"],
        ),
      ]);
      let projects: z.infer<typeof ProjectsSchema>["projects"];
      try {
        const response = await fetch(new URL("/api/projects", url), {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(ANSWER_MS),
        });
        projects = ProjectsSchema.parse(await response.json()).projects;
      } catch {
        throw new T3Error("unclear", "B4Work couldn't read the projects in T3 Code.");
      }
      return projects
        .filter(({ deletedAt }) => !deletedAt)
        .map((project) => ({
          id: project.id,
          title: project.title,
          folder: project.workspaceRoot,
          isArchived: Boolean(project.archivedAt),
          hasOwnModel: Boolean(project.defaultModelSelection),
          usesFolder: project.defaultThreadEnvMode === "local",
        }));
    },

    /** The newest first. */
    async listChats(projectId: string): Promise<T3ChatSummary[]> {
      const chats = await ask(ChatListSchema, ["thread", "list"], ["--project", projectId]);
      return chats.map((chat) => ({
        id: chat.threadId,
        projectId: chat.projectId ?? projectId,
        title: chat.title ?? "",
        link: chat.link,
        environmentId: environmentIn(chat.link),
        model: `${chat.providerInstanceId} ${chat.model}`,
        isByUser: chat.createdBy === "user",
        status: chat.status ?? "idle",
        createdAt: chat.createdAt,
        updatedAt: chat.updatedAt ?? null,
        willGoOn: Boolean(
          chat.blockedOnThreadWait ||
            chat.pendingBackgroundTasks?.length ||
            chat.pullRequests?.some(({ watching }) => watching),
        ),
        waitingForInput: Boolean(chat.waitingForInput),
        settled: Boolean(chat.settled),
        settledAt: chat.settledAt ?? null,
        snoozed: Boolean(chat.snoozed),
        isSubagent: Boolean(chat.parentThreadId),
        pullRequests: (chat.pullRequests ?? []).flatMap((pr) =>
          pr.url
            ? [
                {
                  url: pr.url,
                  number: pr.number ?? null,
                  repository: pr.repository ?? null,
                  state: pr.state ?? null,
                  watching: Boolean(pr.watching),
                },
              ]
            : [],
        ),
      }));
    },

    /** What a chat runs with. */
    async getModel(chatId: string): Promise<T3Model> {
      checkChatId(chatId);
      const chosen = await ask(ModelSchema, ["thread", "configure"], [chatId]);
      return {
        provider: chosen.instanceId,
        model: chosen.model,
        options: (chosen.options ?? []).map(({ id, value }) => ({
          id,
          value: typeof value === "number" ? String(value) : value,
        })),
      };
    },

    /** Starts an agent in the background, and returns the id of its chat. */
    async start(input: {
      project: T3ProjectDetails;
      title: string;
      model: T3Model | null;
      /** An agent with a copy of the code should know where the original is. */
      message: (hasOwnCopy: boolean) => string;
    }): Promise<string> {
      const { project, model } = input;
      const args = ["--title", readableAsArgument(input.title)];
      if (model && !project.hasOwnModel) {
        validateT3Model(model);
        args.push("--provider", model.provider, "--model", model.model);
        for (const { id, value } of model.options) args.push("--option", `${id}=${value}`);
      }
      const startFrom = async (version: string | null) => {
        const copy = version === null ? [] : ["--worktree", version];
        try {
          const chat = await ask(
            z.object({ threadId: z.string() }),
            ["thread", "start"],
            [...args, ...copy, project.id, "-"],
            input.message(version !== null),
            START_MS,
          );
          return chat.threadId;
        } catch (err) {
          if (!(err instanceof T3Error) || err.reason !== "unclear") throw err;
          const hint = "Look there if the agent has started, before you start another one.";
          throw new T3Error("unclear", `${err.message} ${hint}`);
        }
      };
      if (project.usesFolder) return startFrom(null);
      // A copy for each agent, so that several can work at a time and nobody touches open work
      for (const version of ["origin/HEAD", "HEAD"]) {
        try {
          return await startFrom(version);
        } catch (err) {
          if (!(err instanceof T3Error) || err.reason !== "refused") throw err;
          if (/is not a git repository/i.test(err.message)) break;
          if (!/does not resolve/i.test(err.message)) throw err;
        }
      }
      return startFrom(null);
    },

    /** The agent gets it next, or as the answer that it waits for. */
    async send(chatId: string, message: string): Promise<void> {
      checkChatId(chatId);
      await run(["thread", "send"], [chatId, "-"], message);
    },

    async look(chatId: string): Promise<T3Chat> {
      checkChatId(chatId);
      const { thread, messages, error } = await ask(
        ShownChatSchema,
        ["thread", "show"],
        [chatId, "--messages", "5"],
      );
      return {
        environmentId: environmentIn(thread.link),
        projectId: thread.projectId,
        state:
          thread.status === "waiting" || thread.pendingRequestCount
            ? "needs_user"
            : WORKING.has(thread.status)
              ? "working"
              : "stopped",
        wasStopped: STOPPED_BY_SOMEONE.has(thread.status),
        lastMessage: messages.findLast(({ role }) => role === "assistant")?.text.trim() || null,
        error: error?.trim() || null,
      };
    },

    /** Shows a chat to the user. This also opens the app. */
    async open(chatId: string, environmentId: string): Promise<void> {
      const address = [environmentId, chatId].map(encodeURIComponent).join("/");
      const isOpen = await place.openAddress(`t3code://threads/${address}`);
      if (!isOpen) throw new T3Error("away", "B4Work couldn't open T3 Code. Open it yourself.");
    },
  };
}
export type T3Code = ReturnType<typeof createT3Code>;

const GONE = "Its chat isn't in T3 Code anymore.";

function toError(exitCode: number | null, output: string): T3Error {
  if (/no running T3 Code server/i.test(output)) {
    return new T3Error("away", "T3 Code isn't open. Open it, and try again.");
  }
  if (/thread was not found|is no longer available/i.test(output)) return new T3Error("gone", GONE);
  const said = output.replace(/^\s*ERROR\s+/, "").trim();
  const problem =
    exitCode === null
      ? `The command of T3 Code didn't start: ${said}`
      : `T3 Code said: ${said || `error ${exitCode}`}`;
  return new T3Error("refused", problem);
}

/** The links of its chats end with where they are and which one it is. */
function environmentIn(link: string): string | null {
  return /\/threads\/([^/]+)\/[^/]+$/.exec(link)?.[1] ?? null;
}

/** Someone else may have written it, such as the sender of an email. */
export function readableAsArgument(title: string, windows = process.platform === "win32"): string {
  const safe = windows ? title.replace(/["%!&|<>^()]+/g, " ") : title;
  return (
    safe
      .replace(/\s+/g, " ")
      .replace(/^[-\s]+/, "")
      .trim() || "B4Work"
  );
}
