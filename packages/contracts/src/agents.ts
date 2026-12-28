import { formatSilentSince } from "./date.ts";

/** Per-Space and global permission tiers for connected AI agents (#117). */
export const AGENT_ACCESS_LEVELS = ["change", "ask", "none"] as const;
export type AgentAccessLevel = (typeof AGENT_ACCESS_LEVELS)[number];

/** Stored in `module_configs.settings_json.access` when Agents is turned on. */
export type AgentAccessSetting = "change" | "ask";

/** Exact message shown to agents when a Space is in "Look, and ask before changing" mode. */
export const ASK_FIRST_SPACE_ACCESS_MESSAGE = "You can read this Space. Changes wait for the user.";

/** Reads the configured `"change" | "ask"` level from a module's `settings` map, or `null` if unset. */
export function readAgentAccessSetting(
  settings: Record<string, unknown> | null | undefined,
): AgentAccessSetting | null {
  const raw = settings?.access;
  return raw === "change" || raw === "ask" ? raw : null;
}

/** Resolves the effective permission tier for an `agents` module state (preserving `"change"` default on upgrade). */
export function agentAccessLevel(
  mod:
    | {
        effectiveEnabled: boolean;
        settings?: Record<string, unknown> | null;
      }
    | undefined,
): AgentAccessLevel {
  if (!mod?.effectiveEnabled) return "none";
  return readAgentAccessSetting(mod.settings) ?? "change";
}

/** Interactive chat/MCP agents are treated as silent after one day without a sign. */
export const SILENT_AGENT_AFTER_MS = 24 * 60 * 60 * 1000;

/** Unstarted handoffs (copied prompt, no `b4work_start_work`) show "Not started yet" after a day. */
export const UNSTARTED_HANDOFF_AFTER_MS = 24 * 60 * 60 * 1000;

/** What people call the agents that B4Work knows, by the name they give themselves. */
const AGENT_NAMES: ReadonlyMap<string, string> = new Map([
  ["antigravity", "Antigravity"],
  ["claude-ai", "Claude"],
  ["claude-code", "Claude Code"],
  ["cline", "Cline"],
  ["codex", "Codex"],
  ["copilot-cli", "Copilot CLI"],
  ["cursor", "Cursor"],
  ["gemini-cli", "Gemini CLI"],
  ["goose", "Goose"],
  ["opencode", "OpenCode"],
  ["visual-studio-code", "VS Code"],
  ["windsurf", "Windsurf"],
  ["zed", "Zed"],
]);

/** "Claude Code" for "claude-code", or null for an agent that B4Work doesn't know. */
export function knownAgentName(id: string): string | null {
  if (/^mcp-agent(-\d+)?$/.test(id)) return "Unnamed agent";
  return AGENT_NAMES.get(id) ?? null;
}

/** Agents choose their names, so an unknown one says that it is an agent. It could be "You". */
export function agentName(id: string): string {
  return knownAgentName(id) ?? `Agent (${id})`;
}

/** For an item's agent, which can also be a branch, a chat or the address of a pull request. */
export function agentRefName(ref: string): string {
  return knownAgentName(ref) ?? (chatIdFromT3Link(ref) ? "T3 Code" : ref);
}

/** An item's agent. Items from GitHub have their own address there instead, which says nothing. */
export function readAgentRef(item: {
  agentRef: string | null;
  meta: Record<string, unknown>;
}): string | null {
  const ref = item.agentRef?.trim() || null;
  return ref === item.meta.url ? null : ref;
}

/** What an item says about who it waits for, and with what. */
interface Waiting {
  waitingOn: string | null;
  waitingNote: string | null;
}

/** Starts the note of an item that an agent has handed in. */
export const HANDED_IN = "Ready to check: ";

/** What an agent has done, when the item waits for someone to check that. */
export function readHandedIn({ waitingOn, waitingNote }: Waiting): string | null {
  // Until version 1.7, the note began with "Review ready"
  const found = /^(?:Ready to check|Review ready): (.*)$/s.exec(waitingNote ?? "");
  return waitingOn === "me" ? (found?.[1] ?? null) : null;
}

export const MAX_ANSWERS = 5;
export const MAX_ANSWER_LEN = 100;
export const MAX_OPEN_QUESTIONS = 10;
/** Agents write this after the answer that they would choose, as they do for their own questions. */
const RECOMMENDED = /\s*\(recommended\)$/i;

/** An answer to give with one click. */
export interface SuggestedAnswer {
  text: string;
  isRecommended: boolean;
}

/** One unanswered agent question when an agent has asked several in a row. */
export interface OpenQuestion {
  id: string;
  question: string;
  answers: SuggestedAnswer[];
}

/** Raw stored open-question entry in `item.meta.openQuestions.items`. */
export interface StoredOpenQuestion {
  id: string;
  question: string;
  answers?: string[];
}

function parseSuggestedAnswerOptions(options: unknown): SuggestedAnswer[] {
  if (!Array.isArray(options)) return [];
  const answers = new Map<string, SuggestedAnswer>();
  for (const option of options) {
    if (typeof option !== "string") continue;
    const given = option.replace(/\s+/g, " ").trim();
    const text = given.replace(RECOMMENDED, "");
    if (!text || text.length > MAX_ANSWER_LEN || answers.has(text)) continue;
    answers.set(text, { text, isRecommended: text !== given });
  }
  return [...answers.values()].slice(0, MAX_ANSWERS);
}

/** Joins multiple open questions into a concise `waitingNote` (capped at 500 chars). */
export function formatOpenQuestionsNote(
  questions: ReadonlyArray<{ question: string }>,
  maxLen = 500,
): string {
  const joined = questions
    .map((q) => q.question.trim())
    .filter(Boolean)
    .join(" · ");
  return joined.length <= maxLen ? joined : `${joined.slice(0, maxLen - 1)}…`;
}

/** The answers that an agent has suggested to the question that the item waits with. */
export function readSuggestedAnswers(
  item: Waiting & { meta: Record<string, unknown> },
): SuggestedAnswer[] {
  const { to, options } = (item.meta.answers ?? {}) as { to?: unknown; options?: unknown };
  // They stay on the item once it waits for something else
  const isOpen = item.waitingOn === "me" && item.waitingNote === to;
  if (!isOpen) return [];
  return parseSuggestedAnswerOptions(options);
}

/** Raw stored open questions (preserving original `(Recommended)` labels) when 2+ are open. */
export function readStoredOpenQuestions(
  item: Waiting & { meta: Record<string, unknown> },
): StoredOpenQuestion[] {
  if (item.waitingOn !== "me" || readHandedIn(item) !== null || isSilentAgentReturn(item)) {
    return [];
  }
  const raw = item.meta.openQuestions as { to?: unknown; items?: unknown } | undefined;
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.to !== "string" ||
    raw.to !== item.waitingNote ||
    !Array.isArray(raw.items)
  ) {
    return [];
  }
  const out: StoredOpenQuestion[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { id?: unknown; question?: unknown; answers?: unknown };
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    if (typeof rec.question !== "string" || !rec.question.trim()) continue;
    if (seen.has(rec.id)) continue;
    seen.add(rec.id);
    const answers = Array.isArray(rec.answers)
      ? rec.answers.filter((opt): opt is string => typeof opt === "string" && opt.trim().length > 0)
      : undefined;
    out.push({
      id: rec.id,
      question: rec.question.trim(),
      ...(answers && answers.length > 0 ? { answers } : {}),
    });
    if (out.length >= MAX_OPEN_QUESTIONS) break;
  }
  return out.length >= 2 ? out : [];
}

/**
 * Unanswered agent questions on an item when an agent has asked more than one in a row.
 * Returns `[]` for single-question items (which use `waitingNote` + `readSuggestedAnswers`).
 */
export function readOpenQuestions(
  item: Waiting & { meta: Record<string, unknown> },
): OpenQuestion[] {
  return readStoredOpenQuestions(item).map(({ id, question, answers }) => ({
    id,
    question,
    answers: parseSuggestedAnswerOptions(answers),
  }));
}

/**
 * T3 Code is an app where people run agents, each in a chat of its own. What an agent does there
 * has a thread id that starts with this. The id of the chat comes after it.
 */
export const T3_THREAD_PREFIX = "t3:";

/** Starts the thread id of a reply that waits to be sent to its chat in T3 Code. */
export const T3_WAITING_PREFIX = "t3-waits:";

/** Starts the thread id of a 1-click reply paused briefly for Undo before sending to T3 Code. */
export const T3_SOON_PREFIX = "t3-soon:";

/** Starts the thread id of a reply that did not reach its chat in T3 Code. */
export const T3_REFUSED_PREFIX = "t3-refused:";

/**
 * Why a comment cannot be edited by a human user, or `null` if it can.
 * Only human-authored comments that haven't been delivered to or queued for an agent in T3 Code
 * (and aren't system approval records) may be edited.
 */
export function getCommentEditBlockReason(comment: {
  actorType: string;
  kind: string;
  threadId: string | null;
}): string | null {
  if (comment.actorType !== "user") {
    return "Only your own comments can be changed.";
  }
  if (comment.kind === "approved") {
    return "An approval record can't be changed here.";
  }
  if (
    comment.threadId?.startsWith(T3_WAITING_PREFIX) ||
    comment.threadId?.startsWith(T3_SOON_PREFIX)
  ) {
    return "This reply is waiting to be sent to the agent, so its text is fixed.";
  }
  if (comment.threadId?.startsWith(T3_THREAD_PREFIX)) {
    return comment.kind === "handoff"
      ? "This hand-off has already gone to the agent, so it can't be changed here."
      : "This reply has already gone to the agent, so it can't be changed here.";
  }
  return null;
}

/** Text someone can paste into an agent's terminal after answering a question in B4Work. */
export function answerFollowUpMessage(title: string): string {
  return `I answered in B4Work: "${title}". Go on.`;
}

/** Known agent name for a toast or notice, or "the agent" / "The agent" when unknown. */
export function agentLabelForNotice(
  item: { agentRef: string | null; meta: Record<string, unknown> },
  options: { capitalize?: boolean } = {},
): string {
  const ref = readAgentRef(item);
  if (ref) {
    const known = knownAgentName(ref) ?? knownAgentName(agentIdFromClient(ref));
    if (known && known !== "Unnamed agent") return known;
  }
  return options.capitalize ? "The agent" : "the agent";
}

export function canEditComment(comment: {
  actorType: string;
  kind: string;
  threadId: string | null;
}): boolean {
  return getCommentEditBlockReason(comment) === null;
}

const T3_LINK =
  /^(?:t3-thread:\/\/v\d+|t3code(?:-[a-z]+)?:\/\/threads|https:\/\/app\.t3\.codes\/threads)\/[^/\s]+\/([^/?#\s]+)\/?$/;

/** The id of the chat that a link opens in T3 Code. Agents leave such links to say where they are. */
export function chatIdFromT3Link(link: string): string | null {
  const id = T3_LINK.exec(link.trim())?.[1];
  if (!id) return null;
  try {
    return decodeURIComponent(id);
  } catch {
    return null;
  }
}

/** Who made a change or wrote a comment. */
export function actorName(actor: { actorType: string; actorId: string }): string {
  if (actor.actorType === "user") return "You";
  return actor.actorType === "agent" ? agentName(actor.actorId) : "B4Work";
}

/** A short name from what an agent's program calls itself, such as "codex" for "codex-mcp-client". */
export function agentIdFromClient(name: string | undefined): string {
  const id = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/-mcp-client.*$/, "")
    .replace(/-(client|vscode)$/, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return id && id !== "mcp" ? id : "mcp-agent";
}

function readIsoMeta(meta: Record<string, unknown>, key: string): string | null {
  const value = meta[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** When the current agent started work via `b4work_start_work`. */
export function readAgentStartedAt(meta: Record<string, unknown>): string | null {
  return readIsoMeta(meta, "agentStartedAt");
}

/** When the current agent was last heard of on this item or its subtasks. */
export function readAgentLastSignAt(meta: Record<string, unknown>): string | null {
  return readIsoMeta(meta, "agentLastSignAt");
}

/** The `lastSign` timestamp recorded when B4Work returned this item due to agent silence. */
export function readAgentSilentSince(meta: Record<string, unknown>): string | null {
  return readIsoMeta(meta, "agentSilentSince");
}

/** When the user clicked "Leave it" on a silent-returned item. */
export function readAgentSilentLeftAt(meta: Record<string, unknown>): string | null {
  return readIsoMeta(meta, "agentSilentLeftAt");
}

/** Whether an item is waiting for the user because its agent went silent for a day. */
export function isSilentAgentReturn(item: {
  waitingOn: string | null;
  meta: Record<string, unknown>;
}): boolean {
  return item.waitingOn === "me" && readAgentSilentSince(item.meta) !== null;
}

/** Normalized agent ID that owns an item, when known from `meta.agentActorId` or `agentRef`. */
export function itemAgentId(item: {
  agentRef: string | null;
  meta: Record<string, unknown>;
}): string | null {
  const stored = readIsoMeta(item.meta, "agentActorId");
  if (stored) return agentIdFromClient(stored);
  const ref = readAgentRef(item);
  if (!ref) return null;
  const normalized = agentIdFromClient(ref);
  return knownAgentName(normalized) !== null ? normalized : null;
}

/**
 * Whether `actorId` matches the agent assigned to `item` (matching normalized agent IDs so two
 * windows of the same agent count as one).
 */
export function isSameItemAgent(
  item: { agentRef: string | null; meta: Record<string, unknown> },
  actorId: string,
): boolean {
  const caller = agentIdFromClient(actorId);
  const owner = itemAgentId(item);
  if (owner !== null) return owner === caller;
  const ref = readAgentRef(item);
  if (ref && !ref.includes("/") && !ref.includes(":")) {
    return agentIdFromClient(ref) === caller;
  }
  return false;
}

/** Human-readable name for the agent assigned to an item. */
export function itemAgentLabel(item: {
  agentRef: string | null;
  meta: Record<string, unknown>;
}): string {
  const stored = readIsoMeta(item.meta, "agentActorId");
  if (stored) return agentName(stored);
  const ref = readAgentRef(item);
  if (ref) return agentRefName(ref);
  return "The agent";
}

/** Formats the Needs me note for a silent agent: `"Claude Code hasn't been heard of since Fri, 10:25 PM"`. */
export function formatSilentAgentNote(
  item: { agentRef: string | null; meta: Record<string, unknown> },
  lastSignIso: string,
  now: Date = new Date(),
): string {
  return `${itemAgentLabel(item)} hasn't been heard of since ${formatSilentSince(lastSignIso, now)}`;
}
