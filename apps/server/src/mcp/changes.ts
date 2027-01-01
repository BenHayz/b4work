import { randomUUID } from "node:crypto";
import {
  type AgentApi,
  ApiError,
  type ChangeBy,
  type Command,
  type CommandEffects,
  headerSafe,
  type RequestOutcome,
} from "./api.ts";
import { isId, shortId } from "./ids.ts";

/** Changes further apart than this don't belong together. */
const PAUSE_MS = 2 * 60_000;

export type ChangeRunResult<T> =
  | { queued: true; requestId: string; status: "waiting" }
  | { queued?: false; result: T; batchId: string; effects?: CommandEffects };

/**
 * Makes the changes of one agent, and keeps the ones that it makes in one go together. The user can
 * then undo them at once, without the agent having to think of it.
 */
export class Changes {
  /** One chat of the agent. B4Work goes by it to tell who works on an item. */
  readonly #threadId: string;
  readonly #api: AgentApi;
  readonly #getAgentId: () => string;
  /** What can still be undone, the newest last. */
  readonly #made: string[] = [];
  #current: string | null = null;
  #lastAt = 0;

  constructor(api: AgentApi, getAgentId: () => string, threadId: string = randomUUID()) {
    this.#api = api;
    this.#getAgentId = getAgentId;
    this.#threadId = threadId;
  }

  /** `apart` keeps a change out of what came before it. */
  async run<T>(command: Command, { apart = false } = {}): Promise<ChangeRunResult<T>> {
    const batchId = this.#next(apart);
    const outcome = await this.#api.run<T>(command, this.#by(batchId));
    if (outcome.queued && outcome.proposal) {
      return { queued: true, requestId: shortId(outcome.proposal.id), status: "waiting" };
    }
    const effectiveBatchId = outcome.autoApproved && outcome.batchId ? outcome.batchId : batchId;
    this.#remember(effectiveBatchId);
    return {
      result: outcome.result,
      batchId: shortId(effectiveBatchId),
      ...(outcome.effects ? { effects: outcome.effects } : {}),
    };
  }

  /** Asks the user first. Some changes they allow without being asked: those are made at once. */
  async propose(
    command: Command,
    request: { title: string; fromOutside?: boolean; basedOnItemId?: string },
  ): Promise<RequestOutcome> {
    const outcome = await this.#api.propose(command, request, this.#by(this.#next()));
    if (outcome.autoApproved && outcome.batchId) this.#remember(outcome.batchId);
    return outcome;
  }

  /** What comes after this is something else. */
  end(): void {
    this.#current = null;
  }

  /** Undoes the changes with this id, or else the last ones, and says what was undone vs kept. */
  async undo(given?: string): Promise<{
    batchId: string;
    undone: string[];
    skipped?: Array<{ id: string; entityType: string; title: string; reason: string }>;
    keptCreated?: Array<{ id: string; entityType: string; title: string; reason: string }>;
    alreadyRevertedCount?: number;
  }> {
    while (true) {
      const batchId = this.#find(given);
      // Undoing is a change too, and stays out of the ones that it undoes
      this.end();
      const command = { commandId: "events.undo_batch", payload: { batchId } };
      let raw:
        | Array<{ summary: string }>
        | {
            events: Array<{ summary: string }>;
            skipped?: Array<{ id: string; entityType: string; title: string; reason: string }>;
            keptCreated?: Array<{ id: string; entityType: string; title: string; reason: string }>;
            alreadyRevertedCount?: number;
          };
      try {
        ({ result: raw } = await this.#api.run<typeof raw>(command, this.#by(randomUUID())));
      } catch (err) {
        if (err instanceof ApiError && err.code === "NOT_FOUND") {
          const missingIndex = this.#made.indexOf(batchId);
          if (missingIndex !== -1) this.#made.splice(missingIndex, 1);
          if (given === undefined) continue;
        }
        throw err;
      }
      const events = Array.isArray(raw) ? raw : raw.events;
      const index = this.#made.indexOf(batchId);
      if (index !== -1) this.#made.splice(index, 1);
      const out: {
        batchId: string;
        undone: string[];
        skipped?: Array<{ id: string; entityType: string; title: string; reason: string }>;
        keptCreated?: Array<{ id: string; entityType: string; title: string; reason: string }>;
        alreadyRevertedCount?: number;
      } = {
        batchId: shortId(batchId),
        undone: events.map(({ summary }) => summary.replace(/^Undid: /, "")),
      };
      if (!Array.isArray(raw)) {
        if (raw.skipped && raw.skipped.length > 0) {
          out.skipped = raw.skipped.map(({ id, entityType, title, reason }) => ({
            id: shortId(id),
            entityType,
            title,
            reason,
          }));
        }
        if (raw.keptCreated && raw.keptCreated.length > 0) {
          out.keptCreated = raw.keptCreated.map(({ id, entityType, title, reason }) => ({
            id: shortId(id),
            entityType,
            title,
            reason,
          }));
        }
        if (raw.alreadyRevertedCount && raw.alreadyRevertedCount > 0) {
          out.alreadyRevertedCount = raw.alreadyRevertedCount;
        }
      }
      return out;
    }
  }

  #find(given: string | undefined): string {
    const batchId =
      given === undefined ? this.#made.at(-1) : this.#made.find((id) => isId(id, given));
    if (batchId) return batchId;
    throw new Error(
      `You made no changes${given ? ` with the ID ${given}` : ""} in this chat. The user can undo older ones in B4Work, under History.`,
    );
  }

  #next(apart = false): string {
    const now = Date.now();
    if (apart || this.#current === null || now - this.#lastAt > PAUSE_MS) {
      this.#current = randomUUID();
    }
    this.#lastAt = now;
    return this.#current;
  }

  #remember(batchId: string): void {
    if (!this.#made.includes(batchId)) this.#made.push(batchId);
  }

  #by(batchId: string): ChangeBy {
    // It goes into a header, which can't have every character
    return {
      agentId: headerSafe(this.#getAgentId()),
      batchId: headerSafe(batchId),
      threadId: headerSafe(this.#threadId),
    };
  }
}
