import { randomUUID } from "node:crypto";
import type { AddedFile, Proposal } from "@b4work/contracts";
import type { B4WorkCore } from "@b4work/core";
import { getDefaultTimezoneSync, type TimezoneSync } from "../timezone.ts";

type QueryValue = string | number | boolean | null | undefined | readonly string[];
export type Query = Record<string, QueryValue>;

/** One of the commands in `packages/core/src/commands.ts`, with what it needs. */
export interface Command {
  commandId: string;
  payload: Record<string, unknown>;
}

/** Who makes a change, and which other changes can be undone with it. */
export interface ChangeBy {
  agentId: string;
  batchId: string;
  threadId: string;
}

export interface RequestOutcome {
  proposal: Proposal;
  /** Whether the user allows this without being asked. */
  autoApproved: boolean;
  batchId: string | null;
}

/** Who is reading or writing over this MCP connection. */
export interface AgentIdentity {
  agentId: string;
  threadId: string;
}

export interface CommandEffects {
  endedRepeat?: boolean;
  endedRepeatCount?: number;
  archivedBecauseNoCanceledStatus?: boolean;
  lastOccurrence?: boolean;
  textEdit?: { replacements: number; lines: string[] };
  refactoredPages?: number;
  refactoredItems?: number;
  refactoredComments?: number;
  refactoredTemplates?: number;
  refactoredInstructions?: number;
  skippedClosedSpaceLinks?: number;
}

export interface CommandRunOutcome<T> {
  result: T;
  effects?: CommandEffects;
  /** True when an ask-first Space turned the command into a pending proposal. */
  queued?: boolean;
  proposal?: Proposal;
  /** True when a Standing Order auto-approved and executed the queued proposal. */
  autoApproved?: boolean;
  /** Server-allocated batchId when auto-approved by a Standing Order. */
  batchId?: string | null;
}

/** What agents can do with B4Work, whether it is running or not. */
export interface AgentApi {
  get<T>(path: string, query?: Query): Promise<T>;
  run<T>(command: Command, by: ChangeBy): Promise<CommandRunOutcome<T>>;
  /** Asks the user first. */
  propose(
    command: Command,
    request: { title: string; fromOutside?: boolean; basedOnItemId?: string },
    by: ChangeBy,
  ): Promise<RequestOutcome>;
  /** The content of a file that a text points to. */
  getFile(address: string): Promise<Uint8Array>;
  addFile(name: string, content: Uint8Array): Promise<AddedFile>;
  /** Returns a view of this API that identifies the agent on read requests too. */
  withIdentity?(getIdentity: () => AgentIdentity): AgentApi;
}

export class ApiError extends Error {
  readonly code: string;
  readonly moduleId?: string;

  constructor(message: string, code: string, moduleId?: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.moduleId = moduleId;
  }
}

type Send = (path: string, init: RequestInit) => Response | Promise<Response>;

const TIMEOUT_MS = 30_000;

export function connectToDaemon(
  baseUrl: string,
  token: string,
  options: { timezoneSync?: TimezoneSync } = {},
): AgentApi {
  const root = baseUrl.replace(/\/+$/, "");
  const timezoneSync = options.timezoneSync ?? getDefaultTimezoneSync();
  return createApi(token, async (path, init) => {
    try {
      const res = await fetch(root + path, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      timezoneSync.applyDaemonHint(res.headers.get("x-b4work-time-zone"));
      return res;
    } catch (err) {
      throw err instanceof Error && err.name === "TimeoutError"
        ? new ApiError("B4Work didn't answer in time. Try again.", "TIMEOUT")
        : new ApiError("B4Work isn't running. The user can start it with `b4work start`.", "OFF");
    }
  });
}

/** Works on the data file itself, for when B4Work isn't running, with the same code and rules. */
export async function openDataFile(
  core: B4WorkCore,
  options: { timezoneSync?: TimezoneSync } = {},
): Promise<AgentApi> {
  const { createApp } = await import("../app.ts");
  const agentToken = randomUUID();
  const app = createApp(core, {
    authToken: randomUUID(),
    agentToken,
    timezoneSync: options.timezoneSync,
  });
  return createApi(agentToken, (path, init) => app.request(path, init));
}

export function headerSafe(value: string): string {
  return value.replace(/[^\x21-\x7e]+/g, "-");
}

function createApi(token: string, send: Send, getIdentity?: () => AgentIdentity): AgentApi {
  const ask = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const identity = getIdentity?.();
    const identityHeaders = identity
      ? {
          "x-b4work-actor-type": "agent",
          "x-b4work-actor-id": headerSafe(identity.agentId),
          "x-b4work-thread-id": headerSafe(identity.threadId),
        }
      : {};
    const headers = { ...identityHeaders, ...init.headers, authorization: `Bearer ${token}` };
    const response = await send(path, { ...init, headers });
    if (!response.ok) throw await readError(response);
    return response;
  };
  const request = async <T>(path: string, init?: RequestInit): Promise<T> =>
    (await (await ask(path, init)).json()) as T;
  const post = <T>(path: string, body: unknown, by: ChangeBy) =>
    request<T>(path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: {
        "content-type": "application/json",
        "x-b4work-actor-type": "agent",
        "x-b4work-actor-id": headerSafe(by.agentId),
        "x-b4work-batch-id": headerSafe(by.batchId),
        "x-b4work-thread-id": headerSafe(by.threadId),
      },
    });

  return {
    get: (path, query = {}) => request(path + toSearch(query)),
    run: async <T>({ commandId, payload }: Command, by: ChangeBy) => {
      const response = await post<{
        result: T;
        effects?: CommandEffects;
        queued?: boolean;
        proposal?: Proposal;
        autoApproved?: boolean;
        batchId?: string | null;
      }>(`/api/commands/${commandId}`, payload, by);
      return {
        result: response.result,
        ...(response.effects ? { effects: response.effects } : {}),
        ...(response.queued ? { queued: true } : {}),
        ...(response.proposal ? { proposal: response.proposal } : {}),
        ...(response.autoApproved ? { autoApproved: true } : {}),
        ...(response.batchId !== undefined ? { batchId: response.batchId } : {}),
      };
    },
    propose: ({ commandId, payload }, { title, fromOutside, basedOnItemId }, by) =>
      post(
        "/api/proposals",
        {
          commandId,
          payload,
          title,
          tainted: fromOutside,
          ...(basedOnItemId ? { basedOnItemId } : {}),
        },
        by,
      ),
    getFile: async (address) => new Uint8Array(await (await ask(address)).arrayBuffer()),
    addFile: async (name, content) => {
      const { file } = await request<{ file: AddedFile }>(path`/api/files?name=${name}`, {
        method: "POST",
        // Its types leave out that this can be sent as it is
        body: content as Uint8Array<ArrayBuffer>,
        headers: { "content-type": "application/octet-stream" },
      });
      return file;
    },
    withIdentity: (nextGetIdentity) => createApi(token, send, nextGetIdentity),
  };
}

function toSearch(query: Query): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    // For the API, null as a text means "none", such as items without a Space
    if (value === undefined) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    search.set(key, String(value));
  }
  return search.size > 0 ? `?${search}` : "";
}

async function readError(response: Response): Promise<ApiError> {
  if (response.status === 401) {
    return new ApiError(
      "B4Work doesn't accept this connection anymore. The user can connect you again in B4Work, under Settings > Connections.",
      "UNAUTHORIZED",
    );
  }
  // Files answer in words, because people open them in a tab
  const isWords = response.headers.get("content-type")?.startsWith("text/plain");
  const body = (
    isWords ? { error: await response.text() } : await response.json().catch(() => ({}))
  ) as {
    error?: string;
    code?: string;
    details?: { moduleId?: string };
    issues?: Array<{ path: Array<string | number>; message: string }>;
  };
  const issues = (body.issues ?? [])
    .slice(0, 5)
    .map(({ path, message }) => (path.length > 0 ? `${path.join(".")}: ${message}` : message));
  const message = body.error ?? `B4Work answered with an error (${response.status})`;
  const moduleId = typeof body.details?.moduleId === "string" ? body.details.moduleId : undefined;
  return new ApiError(
    issues.length > 0 ? `${message}: ${issues.join("; ")}` : message,
    body.code ?? "UNKNOWN",
    moduleId,
  );
}

/** Fills ids into an address. They come from agents, so they must not lead anywhere else. */
export function path(parts: TemplateStringsArray, ...ids: string[]): string {
  const encoded = ids.map((id) => {
    if (/^\.{0,2}$/.test(id)) throw new Error(`"${id}" isn't an ID.`);
    return encodeURIComponent(id);
  });
  return String.raw({ raw: parts }, ...encoded);
}

/** For what is only there while a module is on. Never swallows an Agents refusal. */
export function orIfOff<T>(fallback: T, moduleId?: string): (err: unknown) => T {
  return (err) => {
    if (err instanceof ApiError && err.code === "MODULE_DISABLED") {
      if (err.moduleId === "agents") throw err;
      if (moduleId === undefined || err.moduleId === moduleId) return fallback;
    }
    throw err;
  };
}
