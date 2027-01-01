import {
  cleanLine,
  cleanText,
  isDateKey,
  normalizeStartTime,
  parseScheduledForInput,
} from "@b4work/contracts";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AgentApi } from "./api.ts";
import type { Changes } from "./changes.ts";

/** What a tool works with. */
export interface Context {
  api: AgentApi;
  changes: Changes;
  /** Normalized ID of the calling agent (such as `"claude-code"` or `"codex"`). */
  getAgentId: () => string;
  /** Where the files of texts are, if that is on this computer. */
  filesDir: string | null;
  /** The folders that the agent can add files from. */
  findWorkFolders: () => Promise<string[]>;
  /** Whether a file path falls in a protected/denied directory (B4Work data, temp, credentials, OS roots). */
  isDeniedPath: (targetPath: string) => Promise<boolean>;
}

/** An answer with a picture, for agents that can see. */
export class PictureAnswer {
  readonly facts: Record<string, unknown>;
  readonly type: string;
  readonly content: Uint8Array;

  constructor(facts: Record<string, unknown>, type: string, content: Uint8Array) {
    this.facts = facts;
    this.type = type;
    this.content = content;
  }
}

/** Agents ask the user before some kinds of tools, and may repeat others when a call fails. */
const EFFECTS = {
  reads: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  adds: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  changes: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  "changes or adds": { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
} satisfies Record<string, ToolAnnotations>;

/** What an agent has given for these fields. */
export type ToolShape = Record<string, z.ZodType>;
export type Input<Shape extends ToolShape> = z.output<z.ZodObject<Shape>>;

export interface Tool {
  name: string;
  title: string;
  about: string;
  annotations: ToolAnnotations;
  /** Unknown fields are mistakes, and an agent has to learn of them. */
  input: z.ZodObject<ToolShape, z.core.$strict>;
  /** Takes what the schema above has checked. */
  run(input: unknown, context: Context): Promise<unknown>;
}

export function defineTool<Shape extends ToolShape>(tool: {
  name: string;
  title: string;
  about: string;
  effect: keyof typeof EFFECTS;
  input: Shape;
  run(input: Input<Shape>, context: Context): Promise<unknown>;
}): Tool {
  const { name, title, about, effect } = tool;
  return {
    name,
    title,
    about,
    annotations: { ...EFFECTS[effect], openWorldHint: false },
    input: z.object(tool.input).strict(),
    run: (input, context) => tool.run(input as Input<Shape>, context),
  };
}

// Parts of an input. Each call makes a new schema, because a definition would otherwise point to the
// first field with the same one ("$ref"), and not every agent understands that.

// They leave out limits that go without saying, because each agent reads all definitions.

const isFilled = (value: string) => value !== "";

/** Single-line text: strips invisible, bidi, and control chars and collapses whitespace. */
export function line(maxLength: number) {
  return z.string().trim().max(maxLength).transform(cleanLine).refine(isFilled, "This is empty");
}

/** Multi-line text: strips invisible, bidi, and unsafe control chars while keeping newlines and tabs. */
export function text(maxLength: number) {
  return z
    .string()
    .trim()
    .max(maxLength)
    .transform((value) => cleanText(value).trim())
    .refine(isFilled, "This is empty");
}

/** Optional or empty-allowed multi-line Markdown text. */
export function markdown() {
  return z.string().transform(cleanText);
}

/** The name or the ID of something. */
export function name() {
  return z.string().trim().refine(isFilled, "This is empty");
}

export function day() {
  return z.string().refine(isDateKey, "Use a date such as 2026-12-24");
}

export function dayOrTime() {
  return z
    .string()
    .refine(
      (value) => parseScheduledForInput(value) !== null,
      "Use a date such as 2026-12-24, or a date and time such as 2026-12-24T14:30",
    );
}

export function clockTime() {
  return z
    .string()
    .refine((value) => normalizeStartTime(value) !== null, "Use a 24-hour time such as 14:30");
}

/** A list. Agents may give one text alone. */
export function listOf<T extends z.ZodType>(
  entry: T,
  maxLength: number,
  options?: { min?: number; minMessage?: string },
) {
  const base = z.array(entry).max(maxLength);
  const schema = options?.min !== undefined ? base.min(options.min, options.minMessage) : base;
  return z.preprocess((given) => (typeof given === "string" ? [given] : given), schema);
}

export function itemId() {
  return name().describe("ID of the item, 6 characters or more");
}

export function version() {
  return z.number().int().describe("The version you read. Nothing changes if there is a newer one");
}
