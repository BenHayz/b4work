import { z } from "zod";

// T3 Code is an app where people run AI agents on their computer, each in a chat of its own

const T3ModelSchema = z
  .object({
    /** The agent as T3 Code calls it, such as "claudeAgent" or "codex". */
    provider: z.string().min(1).max(100),
    model: z.string().min(1).max(200),
    /** How hard it thinks, and the like. */
    options: z
      .array(
        z
          .object({ id: z.string().min(1).max(100), value: z.union([z.string(), z.boolean()]) })
          .strict(),
      )
      .max(20),
  })
  .strict();
export type T3Model = z.infer<typeof T3ModelSchema>;

/** Lets people start an agent on an item in T3 Code. Off until someone switches it on. */
export interface T3Settings {
  enabled: boolean;
  /** When it was last switched on. B4Work leaves alone what happened before that. */
  since: string | null;
  /** What new chats run with, unless their project in T3 Code says something else. */
  model: T3Model | null;
  /** How many agents may start within an hour. Those that email started count too. */
  maxPerHour: number;
  /** Keep B4Work in sync with open pull requests and waiting chats in T3 Code. */
  syncThreads: boolean;
}

export const DEFAULT_T3_SETTINGS: T3Settings = {
  enabled: false,
  since: null,
  model: null,
  maxPerHour: 10,
  syncThreads: false,
};

export const UpdateT3SettingsInputSchema = z
  .object({
    enabled: z.boolean(),
    model: T3ModelSchema,
    maxPerHour: z.number().int().min(1).max(100),
    syncThreads: z.boolean(),
  })
  .partial()
  .strict();
export type UpdateT3SettingsInput = z.infer<typeof UpdateT3SettingsInputSchema>;

export interface T3DisabledNotice {
  /** Open items whose agent in T3 Code keeps working on its own. */
  activeAgents: number;
  /** Queued replies that were cancelled instead of being sent later. */
  cancelledReplies: number;
}

export interface T3SyncResult {
  created: number;
  updated: number;
  completed: number;
  skipped: number;
  totalProcessed: number;
  batchId: string | null;
}

export interface T3Status {
  settings: T3Settings;
  /** Whether it's on the computer that B4Work runs on. */
  isInstalled: boolean;
  /** Set right after switching T3 Code off when agents are still working or replies were cancelled. */
  disabledNotice?: T3DisabledNotice | null;
}

export interface T3Project {
  id: string;
  title: string;
  folder: string;
  isArchived: boolean;
}

export const WorkOnItemInputSchema = z
  .object({
    /** Where to do it. B4Work asks when it can't tell. */
    projectId: z.string().min(1).max(200).optional(),
    /** Whether everything in the item's Space is done there, so that B4Work need not ask again. */
    isForSpace: z.boolean().optional(),
  })
  .strict();
export type WorkOnItemInput = z.infer<typeof WorkOnItemInputSchema>;

/** What the user can choose from when they start an agent on an item. */
export interface T3ProjectChoice {
  projects: T3Project[];
  suggestedId: string | null;
  /** The one for everything in the item's Space: the user's choice, or where its folder is. */
  spaceProjectId: string | null;
  /** Whether an agent has the item already, which won't hear of another one. */
  hasAgent: boolean;
}

export type WorkOnItemResult =
  | { status: "started"; projectTitle: string }
  /** B4Work can't tell where, or an agent has the item already. */
  | { status: "needs_project" };

/**
 * What became of a reply to an agent that works in T3 Code. The user can take it back while it goes
 * out `soon`, or `waits` until T3 Code is open. When T3 Code `refused` it, or didn't say if the
 * agent has it, the item is back with the user.
 */
export type T3Delivery =
  | { status: "sent" | "soon" | "waits" }
  | { status: "refused"; problem: string };
