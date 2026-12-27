import { randomUUID } from "node:crypto";
import {
  type Actor,
  type ActorType,
  type AskHumanInput,
  agentIdFromClient,
  agentName,
  type FinishAgentWorkInput,
  getLocalTime,
  HANDED_IN,
  type HandoffToAgentInput,
  type HandoffToAgentResult,
  type Item,
  type ItemComment,
  inferItemLinkKind,
  isSameItemAgent,
  isSilentAgentReturn,
  itemAgentLabel,
  knownAgentName,
  MAX_ITEM_LINKS,
  normalizeItemLinkKey,
  readAgentRef,
  readAgentStartedAt,
  readHandedIn,
  readItemLinks,
  readSpaceAgentInstructions,
  type StartAgentWorkInput,
  type StartAgentWorkResult,
  validateItemLinkUrl,
} from "@b4work/contracts";
import { clearAgentTrackingMeta, clearSilentAgentMarkers, isClosed } from "./agentActivity.ts";
import { isWaitingNoteFromUserAnswer, recordAgentItemRead } from "./agentReads.ts";
import { createItemComment } from "./comments.ts";
import { type CoreContext, DEFAULT_ACTOR, type MutationOptions } from "./context.ts";
import { B4WorkError } from "./errors.ts";
import { chatIdOf, getItemChats, type Move } from "./itemChats.ts";
import { getSetBy, listHandovers } from "./itemEvents.ts";
import { createItem, listBlockedByItems } from "./items.ts";
import { type ItemCommentRow, mapItemCommentRow } from "./mappers.ts";
import { listStatuses } from "./statuses.ts";
import { normalizePrUrl } from "./t3Sync.ts";

export { isClosed };

// An item on its way through an agent's hands: handed over, taken on, asked about and handed in

const MAX_NOTE_LEN = 500;

function clip(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

function assertAgentsAllowedForItem(ctx: CoreContext, spaceId: string | null): void {
  if (spaceId !== null) {
    ctx.assertModuleEnabled("agents", spaceId);
    return;
  }
  const mode =
    ctx.listEffectiveModules().find((m) => m.manifest.id === "agents")?.globalMode ?? "disabled";
  if (mode !== "enabled") {
    throw new B4WorkError(
      "MODULE_DISABLED",
      mode === "per_space"
        ? 'Module "Agents" is in per-Space mode; items in No Space cannot be handed off to agents'
        : 'Module "Agents" is currently disabled',
    );
  }
}

function getExistingItem(ctx: CoreContext, itemId: string): Item {
  const item = ctx.getItem(itemId);
  if (!item) throw new B4WorkError("NOT_FOUND", `Item not found: ${itemId}`);
  return item;
}

function assertOpen(ctx: CoreContext, item: Item): void {
  if (!isClosed(ctx, item)) return;
  throw new B4WorkError(
    "VALIDATION",
    `"${item.title}" is done, canceled or archived. Reopen it first.`,
  );
}

function listOpenBlockers(ctx: CoreContext, item: Item): Array<{ id: string; title: string }> {
  return listBlockedByItems(ctx, item)
    .filter((blocker) => blocker.deletedAt === null && !isClosed(ctx, blocker))
    .map(({ id, title }) => ({ id, title }));
}

/** The item, if an agent can begin with it now. */
export function getItemForAgent(ctx: CoreContext, itemId: string): Item {
  const item = getExistingItem(ctx, itemId);
  assertAgentsAllowedForItem(ctx, item.spaceId);
  assertOpen(ctx, item);
  const openBlockers = listOpenBlockers(ctx, item);
  if (openBlockers.length > 0) {
    const titles = openBlockers.map(({ title }) => `"${title}"`).join(", ");
    throw new B4WorkError("CONFLICT", `"${item.title}" is blocked by ${titles}.`, {
      openBlockers,
    });
  }
  return item;
}

/** The status that says the work has begun. Null when the item is further along already. */
export function findInProgressTransitionStatusId(
  ctx: CoreContext,
  spaceId: string | null,
  currentStatusId: string | null,
): string | null {
  if (!spaceId) return null;
  const statuses = listStatuses(ctx, spaceId);
  const current = currentStatusId ? statuses.find((s) => s.id === currentStatusId) : null;
  if (current && current.group !== "backlog" && current.group !== "todo") {
    return null;
  }
  const inProgress = statuses.find((s) => s.group === "in_progress");
  return inProgress && inProgress.id !== currentStatusId ? inProgress.id : null;
}

/** Only for people. Leaves what to do in the item's comments. */
export function handoffItemToAgent(
  ctx: CoreContext,
  input: HandoffToAgentInput,
  options: MutationOptions = {},
): HandoffToAgentResult {
  if (options.actor && options.actor.type !== "user") {
    throw new B4WorkError("FORBIDDEN", "Only a human user can hand off an item to an agent");
  }

  return ctx.conn.transaction(() => {
    const existing = getExistingItem(ctx, input.itemId);
    assertAgentsAllowedForItem(ctx, existing.spaceId);
    assertOpen(ctx, existing);

    const instructions = input.instructions.trim();
    if (!instructions) {
      throw new B4WorkError("VALIDATION", "Handoff instructions cannot be empty");
    }

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId };
    const nextStatusId = input.moveToInProgress
      ? findInProgressTransitionStatusId(ctx, existing.spaceId, existing.statusId)
      : null;

    const {
      askedAbout: _omitAskedAbout,
      _t3WaitingKind: _omitWaitingKind,
      ...withoutAskMeta
    } = existing.meta;
    const clearedMeta = clearAgentTrackingMeta(withoutAskMeta);
    const metaChanged =
      "askedAbout" in existing.meta ||
      "_t3WaitingKind" in existing.meta ||
      clearedMeta !== withoutAskMeta;

    const item = ctx.updateItem(
      existing.id,
      {
        waitingOn: "agent",
        waitingNote: clip(instructions, 240),
        // Otherwise it would still name the last agent
        agentRef: input.agentRef ?? null,
        ...(metaChanged ? { meta: clearedMeta } : {}),
        ...(nextStatusId ? { statusId: nextStatusId } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      },
      batchOpts,
    );
    const comment = createItemComment(
      ctx,
      { itemId: existing.id, body: instructions, kind: "handoff" },
      batchOpts,
    );
    return { item, comment, batchId };
  });
}

/** An agent takes an item on, unless another one has it already. */
export function startAgentWork(
  ctx: CoreContext,
  input: StartAgentWorkInput,
  options: MutationOptions = {},
): StartAgentWorkResult {
  return ctx.conn.transaction(() => {
    const existing = getExistingItem(ctx, input.itemId);
    const actor = options.actor ?? DEFAULT_ACTOR;
    if (actor.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
    } else {
      assertAgentsAllowedForItem(ctx, existing.spaceId);
    }
    assertOpen(ctx, existing);

    const openBlockers = listOpenBlockers(ctx, existing);
    if (openBlockers.length > 0 && !input.allowBlocked) {
      const names = openBlockers.slice(0, 5).map(({ id, title }) => `"${title}" (${id})`);
      if (openBlockers.length > 5) names.push(`${openBlockers.length - 5} more`);
      throw new B4WorkError(
        "CONFLICT",
        `"${existing.title}" is blocked by ${names.join(", ")}. Pass allowBlocked: true only if the user wants you to start anyway.`,
        { openBlockers },
      );
    }

    const agentRef = input.agentRef?.trim() || null;
    const session: AgentSession = {
      agentRef,
      actorId: actor.id,
      threadId: options.threadId ?? null,
    };
    if (actor.type === "agent" && !input.takeover) {
      assertNotTaken(ctx, existing, session);
    }

    const batchId = options.batchId ?? randomUUID();
    const batchOpts: MutationOptions = { ...options, batchId };
    const nextStatusId =
      input.moveToInProgress !== false
        ? findInProgressTransitionStatusId(ctx, existing.spaceId, existing.statusId)
        : null;
    const note = input.note?.trim() || null;
    // What was written while it waited for someone else is about them, and a human answer
    // (such as "June") shouldn't linger on the item as if it were the agent's own status note.
    const lastNote =
      existing.waitingOn === "agent" && !isWaitingNoteFromUserAnswer(ctx, existing)
        ? existing.waitingNote
        : null;
    const existingStartComment =
      actor.type === "agent" && existing.waitingOn === "agent"
        ? findSameSessionStartComment(ctx, existing.id, session, note)
        : null;

    const {
      askedAbout: _omitAskedAbout,
      _t3WaitingKind: _omitWaitingKind,
      ...withoutAskMeta
    } = existing.meta;
    const now = ctx.nowIso();
    const nextAgentRef = chooseAgentRef(ctx, existing, agentRef, actor);
    const nextAgentActorId =
      actor.type === "agent"
        ? agentIdFromClient(actor.id)
        : nextAgentRef && namesAgent(nextAgentRef)
          ? agentIdFromClient(nextAgentRef)
          : typeof existing.meta.agentActorId === "string"
            ? existing.meta.agentActorId
            : null;
    const existingStartedAt = readAgentStartedAt(existing.meta);
    const sameOngoingAgent =
      existingStartedAt !== null &&
      !input.takeover &&
      (actor.type === "agent"
        ? isSameItemAgent(existing, actor.id)
        : nextAgentActorId !== null && existing.meta.agentActorId === nextAgentActorId);
    const baseMeta = clearSilentAgentMarkers(withoutAskMeta);
    const { agentActorId: _omitActorId, ...cleanBaseMeta } = baseMeta;
    const nextMeta: Record<string, unknown> = {
      ...cleanBaseMeta,
      agentStartedAt: sameOngoingAgent ? existingStartedAt : now,
      agentLastSignAt: now,
      ...(nextAgentActorId ? { agentActorId: nextAgentActorId } : {}),
    };

    const item = ctx.updateItem(
      existing.id,
      {
        waitingOn: "agent",
        waitingNote: note ? clip(note, 240) : lastNote,
        agentRef: nextAgentRef,
        meta: nextMeta,
        ...(nextStatusId ? { statusId: nextStatusId } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      },
      batchOpts,
    );
    const comment =
      existingStartComment ??
      createItemComment(
        ctx,
        { itemId: existing.id, body: note ?? "Started work", kind: "handoff" },
        batchOpts,
      );

    if (actor.type === "agent") {
      recordAgentItemRead(ctx, existing.id, actor.id);
    }

    const space = existing.spaceId ? ctx.getSpace(existing.spaceId) : null;
    return {
      item,
      comment,
      batchId,
      statusChanged: nextStatusId !== null,
      spaceInstructions: space ? readSpaceAgentInstructions(space.settings) : null,
      openBlockers,
    };
  });
}

/** Puts a question to the user, about an item or as a new one. */
export function askHuman(
  ctx: CoreContext,
  input: AskHumanInput,
  options: MutationOptions = {},
): Item {
  return ctx.conn.transaction(() => {
    const batchOpts = { ...options, batchId: options.batchId ?? randomUUID() };
    const actor = options.actor ?? DEFAULT_ACTOR;
    const agentRef = input.agentRef?.trim() || null;
    const askedPrs = extractNormalizedPrUrls(input.addLinks);
    let item: Item;
    if (input.itemId) {
      const existing = getExistingItem(ctx, input.itemId);
      if (actor.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(existing.spaceId);
      }
      assertOpen(ctx, existing);
      if (actor.type === "agent") {
        assertNotTaken(
          ctx,
          existing,
          { agentRef, actorId: actor.id, threadId: options.threadId ?? null },
          { allowTakeoverHint: false },
        );
      }
      const now = ctx.nowIso();
      const baseAskMeta = clearSilentAgentMarkers(
        withAskedAbout(
          withLinks(withAnswers(existing.meta, input), input.addLinks),
          askedPrs,
          "question",
        ),
      );
      const keepAgentSign =
        actor.type === "agent" &&
        readAgentStartedAt(existing.meta) !== null &&
        isSameItemAgent(existing, actor.id);
      item = ctx.updateItem(
        existing.id,
        {
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          waitingOn: "me",
          waitingNote: input.question,
          agentRef: chooseAgentRef(ctx, existing, agentRef, actor),
          meta: {
            ...baseAskMeta,
            ...(keepAgentSign ? { agentLastSignAt: now } : {}),
            waitingSince: now,
          },
        },
        batchOpts,
      );
    } else {
      if (actor.type === "agent" && !options.humanApproved) {
        ctx.assertAgentsAllowedForAgent(input.spaceId ?? null);
      }
      item = createItem(
        ctx,
        {
          spaceId: input.spaceId ?? null,
          type: "task",
          title: input.title ?? input.question.slice(0, 80),
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          waitingOn: "me",
          waitingNote: input.question,
          agentRef: agentRef ?? (actor.type === "agent" ? actor.id : null),
          meta: withAskedAbout(
            withLinks(withAnswers({}, input), input.addLinks),
            askedPrs,
            "question",
          ),
          source: "agent",
        },
        batchOpts,
      );
    }
    const body = [input.question, input.details].filter(Boolean).join("\n\n");
    createItemComment(ctx, { itemId: item.id, kind: "question", body }, batchOpts);
    return item;
  });
}

/** Keeps the answers that an agent suggests to its question, instead of those to the last one. */
function withAnswers(meta: Item["meta"], { question, answers }: AskHumanInput): Item["meta"] {
  const { answers: _last, ...others } = meta;
  return answers?.length ? { ...others, answers: { to: question, options: answers } } : others;
}

/** Hands work back for the user to look at, or marks it done. What was done goes in a comment. */
export function finishAgentWork(
  ctx: CoreContext,
  input: FinishAgentWorkInput,
  options: MutationOptions = {},
): Item {
  return ctx.conn.transaction(() => {
    const existing = getExistingItem(ctx, input.itemId);
    const batchOpts = { ...options, batchId: options.batchId ?? randomUUID() };
    const actor = options.actor ?? DEFAULT_ACTOR;
    if (actor.type === "agent" && !options.humanApproved) {
      ctx.assertAgentsAllowedForAgent(existing.spaceId);
    }
    const agentRef = input.agentRef?.trim() || null;
    if (actor.type === "agent") {
      assertNotTaken(
        ctx,
        existing,
        { agentRef, actorId: actor.id, threadId: options.threadId ?? null },
        { allowTakeoverHint: false },
      );
    }
    const needsReview = input.needsReview !== false;
    const closed = isClosed(ctx, existing);
    const now = ctx.nowIso();
    const baseMeta = clearSilentAgentMarkers(withLinks(existing.meta, input.addLinks));
    const handedInPrs = extractNormalizedPrUrls(input.addLinks);
    const keepAgentSign =
      actor.type === "agent" &&
      readAgentStartedAt(existing.meta) !== null &&
      isSameItemAgent(existing, actor.id);
    const nextMeta =
      !closed && needsReview
        ? {
            ...withAskedAbout(baseMeta, handedInPrs, "handoff"),
            ...(keepAgentSign ? { agentLastSignAt: now } : {}),
            waitingSince: now,
          }
        : withAskedAbout(baseMeta, [], null);
    const metaChanged =
      Boolean(input.addLinks?.length) ||
      (!closed && needsReview) ||
      "askedAbout" in existing.meta ||
      "_t3WaitingKind" in existing.meta ||
      "agentSilentSince" in existing.meta ||
      "agentSilentLeftAt" in existing.meta;

    const item = ctx.updateItem(
      existing.id,
      {
        agentRef: chooseAgentRef(ctx, existing, agentRef, actor),
        ...(metaChanged ? { meta: nextMeta } : {}),
        // The user may have closed it already
        ...(closed
          ? {}
          : needsReview
            ? {
                waitingOn: "me" as const,
                waitingNote: clip(HANDED_IN + input.summary, MAX_NOTE_LEN),
              }
            : { waitingOn: null, waitingNote: null, completedAt: now }),
      },
      batchOpts,
    );
    const body = [input.summary, input.details].filter(Boolean).join("\n\n");
    createItemComment(ctx, { itemId: item.id, kind: "handoff", body }, batchOpts);
    return item;
  });
}

function withLinks(
  meta: Record<string, unknown>,
  added: FinishAgentWorkInput["addLinks"],
): Record<string, unknown> {
  if (!added?.length) return meta;
  const links = readItemLinks(meta);
  const known = new Set(links.map(({ url }) => normalizeItemLinkKey(url)));
  for (const { url, title, kind } of added) {
    const check = validateItemLinkUrl(url);
    if (!check.ok) throw new B4WorkError("VALIDATION", check.error);
    const key = normalizeItemLinkKey(check.url);
    if (known.has(key)) continue;
    if (links.length >= MAX_ITEM_LINKS) {
      throw new B4WorkError("VALIDATION", `An item can have at most ${MAX_ITEM_LINKS} links`);
    }
    known.add(key);
    links.push({
      id: randomUUID().slice(0, 12),
      url: check.url,
      ...(title ? { title } : {}),
      kind: kind ?? inferItemLinkKind(check.url),
    });
  }
  return { ...meta, links };
}

function extractNormalizedPrUrls(added: FinishAgentWorkInput["addLinks"]): string[] {
  if (!added?.length) return [];
  const urls = new Set<string>();
  for (const { url } of added) {
    const normalized = normalizePrUrl(url);
    if (normalized) urls.add(normalized);
  }
  return [...urls];
}

function withAskedAbout(
  meta: Record<string, unknown>,
  prUrls: readonly string[],
  kind: "question" | "handoff" | null,
): Record<string, unknown> {
  const { askedAbout: _prevAsked, _t3WaitingKind: _prevKind, ...rest } = meta;
  return {
    ...rest,
    ...(prUrls.length > 0 ? { askedAbout: [...prUrls] } : {}),
    ...(kind !== null ? { _t3WaitingKind: kind } : {}),
  };
}

// ---------------------------------------------------------------------------
// Whose item it is
// ---------------------------------------------------------------------------

/** Whether an agent has the item, or a chat in T3 Code could go on with it. */
export function hasAgent(ctx: Pick<CoreContext, "conn">, item: Item): boolean {
  if (item.waitingOn === "agent" && readAgentRef(item) !== null) return true;
  return getItemChats(ctx, [item]).size > 0;
}

/** The same agent can work in several chats at a time, so its name alone doesn't tell. */
interface AgentSession {
  /** Where it works, such as a chat or a branch, when it said so. */
  agentRef: string | null;
  actorId: string;
  threadId: string | null;
}

function takeoverHint(allowTakeoverHint: boolean, condition: string): string {
  return allowTakeoverHint
    ? `Pass takeover: true only if ${condition}.`
    : `Start work with takeover: true first only if ${condition}.`;
}

function assertNotTaken(
  ctx: CoreContext,
  item: Item,
  session: AgentSession,
  { allowTakeoverHint = true }: { allowTakeoverHint?: boolean } = {},
): void {
  const current = readAgentRef(item);
  if (session.agentRef !== null && session.agentRef === current && !namesAgent(current)) return;

  if (item.waitingOn === "me") {
    if (isSilentAgentReturn(item)) {
      if (isSameItemAgent(item, session.actorId)) return;
      throw new B4WorkError(
        "CONFLICT",
        `"${item.title}" waits for the user because ${itemAgentLabel(item)} hasn't been heard of. ${takeoverHint(allowTakeoverHint, "the user wants you to take over")}`,
      );
    }
    if (readHandedIn(item) !== null) {
      const handedIn = getLastAgentHandoff(ctx, item.id);
      if (handedIn && isSameSession(handedIn, session)) return;
      const who = handedIn ? ` from ${agentName(handedIn.actorId)}` : "";
      throw new B4WorkError(
        "CONFLICT",
        `"${item.title}" waits for the user to check work${who}. ${takeoverHint(allowTakeoverHint, "the user wants you to go on")}`,
      );
    }
    const asked = getOpenQuestion(ctx, item.id);
    if (!asked || isSameSession(asked, session)) return;
    throw new B4WorkError(
      "CONFLICT",
      `"${item.title}" waits for the user to answer a question from ${agentName(asked.actorId)}. ${takeoverHint(allowTakeoverHint, "the user answered it or wants you to go on")}`,
    );
  }
  if (item.waitingOn !== "agent") return;

  const [last, ...earlier] = listHandovers(ctx, item.id);
  if (last?.actorType === "agent") {
    if (isSameSession(last, session)) return;
    throw new B4WorkError(
      "CONFLICT",
      `${agentName(last.actorId)} has been working on "${item.title}" since ${getLocalTime(new Date(last.createdAt))}. ${takeoverHint(allowTakeoverHint, "that was you, or if the user wants you to take over")}`,
    );
  }
  if (last && chatIdOf(last.threadId) && last.threadId !== session.threadId) {
    // Not every agent knows its chat, so one without may be in there
    const isElsewhere =
      chatIdOf(session.threadId) !== null ||
      earlier.some((move) => move.actorType === "agent" && move.threadId === last.threadId);
    if (isElsewhere) {
      throw new B4WorkError(
        "CONFLICT",
        `The user gave "${item.title}" to another chat at ${getLocalTime(new Date(last.createdAt))}. ${takeoverHint(allowTakeoverHint, "the user wants you to do it instead")}`,
      );
    }
  }
  if (
    current !== null &&
    namesAgent(current) &&
    agentIdFromClient(current) !== session.actorId &&
    getSetBy(ctx, item, "agentRef")?.type === "user"
  ) {
    throw new B4WorkError(
      "CONFLICT",
      `The user gave "${item.title}" to ${agentName(agentIdFromClient(current))}. ${takeoverHint(allowTakeoverHint, "the user wants you to do it instead")}`,
    );
  }
}

/**
 * When the same session calls `start_work` again without a new note, reuse its last handoff
 * comment instead of adding another "Started work".
 */
function findSameSessionStartComment(
  ctx: CoreContext,
  itemId: string,
  session: AgentSession,
  note: string | null,
): ItemComment | null {
  const [last] = listHandovers(ctx, itemId);
  if (last?.actorType !== "agent" || !isSameSession(last, session)) return null;
  const comment = getLastAgentHandoff(ctx, itemId);
  if (!comment || !isSameSession(comment, session)) return null;
  return note === null || comment.body === note ? comment : null;
}

function getLastAgentHandoff(ctx: CoreContext, itemId: string): ItemComment | null {
  const row = ctx.conn.db
    .prepare(
      `SELECT * FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL AND kind = 'handoff'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(itemId) as unknown as ItemCommentRow | undefined;
  return row && row.actor_type === "agent" ? mapItemCommentRow(row) : null;
}

function isSameSession(move: Pick<Move, "actorId" | "threadId">, session: AgentSession): boolean {
  return move.threadId !== null && session.threadId !== null
    ? move.threadId === session.threadId
    : move.actorId === session.actorId;
}

/** An agent's question that the user hasn't answered. */
function getOpenQuestion(
  ctx: CoreContext,
  itemId: string,
): Pick<Move, "actorId" | "threadId"> | null {
  const last = ctx.conn.db
    .prepare(
      `SELECT kind, actor_type AS actorType, actor_id AS actorId, thread_id AS threadId
       FROM item_comments
       WHERE item_id = ? AND deleted_at IS NULL AND kind IN ('question', 'answer')
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(itemId) as
    | { kind: string; actorType: ActorType; actorId: string; threadId: string | null }
    | undefined;
  return last?.kind === "question" && last.actorType === "agent" ? last : null;
}

function namesAgent(ref: string): boolean {
  return knownAgentName(agentIdFromClient(ref)) !== null;
}

/**
 * What the item shows as its agent from now on: where the agent says it works, or else what the
 * user or the same agent put there before, or else the agent's name.
 */
function chooseAgentRef(
  ctx: CoreContext,
  item: Item,
  given: string | null,
  actor: Actor,
): string | null {
  if (given !== null || actor.type !== "agent") return given ?? item.agentRef;
  const current = readAgentRef(item);
  if (current === null || namesAgent(current)) return actor.id;
  const setBy = getSetBy(ctx, item, "agentRef");
  return setBy?.type === "user" || setBy?.id === actor.id ? current : actor.id;
}
