import {
  type Actor,
  type Alert,
  formatSilentSince,
  isSilentAgentReturn,
  readAgentLastSignAt,
  readAgentSilentLeftAt,
  readAgentSilentSince,
  readAgentStartedAt,
  SILENT_AGENT_AFTER_MS,
  type SlimEventNotification,
} from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import type { MutationOptions } from "../context.ts";
import {
  type ApprovedEmail,
  addEmail,
  returnSilentEmailItems,
  takeEmailAgentStarts,
} from "../email.ts";
import { recordT3Start } from "../t3.ts";
import { updateT3Settings } from "../t3Settings.ts";

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const agent = (id: string, chat: string): MutationOptions & { actor: Actor } => ({
  actor: { type: "agent", id },
  threadId: `${id}/${chat}`,
});

const CLAUDE_1 = agent("claude-code", "win-1");
const CLAUDE_2 = agent("claude-code", "win-2");
const CODEX = agent("codex", "win-1");

describe("silent agent tracking, last sign, and 24-hour return (#91)", () => {
  let now: Date;
  let core: B4WorkCore;
  let spaceId: string;
  let events: SlimEventNotification[];

  beforeEach(() => {
    // Baseline controlled clock matching tests/setup/clock.mts: Fri Dec 25, 2026 at 22:25 local
    now = new Date(2026, 11, 25, 22, 25, 0);
    core = new B4WorkCore(":memory:", { clock: () => now });
    core.completeOnboarding({ presetId: "builder_pm" });
    spaceId = core.createSpace({ name: "Workshop", template: "project" }).space.id;
    events = [];
    core.onEvent((ev) => events.push(ev));
  });

  afterEach(() => core.close());

  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  const hearAlerts = (): Alert[] => events.splice(0).flatMap((ev) => core.describeAlert(ev) ?? []);

  it("keeps agentStartedAt fixed across questions, answers, waitingNote edits, and Leave it, while resetting on takeover or fresh handoff", () => {
    const item = core.createItem({ spaceId, title: "Sharpen the saw blades" });
    const startedIso = now.toISOString();

    const started = core.startAgentWork({ itemId: item.id }, CLAUDE_1).item;
    expect(readAgentStartedAt(started.meta)).toBe(startedIso);
    expect(readAgentLastSignAt(started.meta)).toBe(startedIso);
    expect(started.meta.agentActorId).toBe("claude-code");

    // 2 hours later: agent asks a question -> agentStartedAt stays, agentLastSignAt moves forward
    advance(2 * HOUR_MS);
    const askedIso = now.toISOString();
    const asked = core.askHuman({ itemId: item.id, question: "Coarse or fine teeth?" }, CLAUDE_1);
    expect(readAgentStartedAt(asked.meta)).toBe(startedIso);
    expect(readAgentLastSignAt(asked.meta)).toBe(askedIso);
    expect(asked.meta.waitingSince).toBe(askedIso);

    // 4 hours later: user replies and hands back -> agentStartedAt still stays, agentLastSignAt stays at ask time
    advance(4 * HOUR_MS);
    const replied = core.replyToItem({
      itemId: item.id,
      body: "Fine teeth",
      handback: "agent",
    }).item;
    expect(readAgentStartedAt(replied.meta)).toBe(startedIso);
    expect(readAgentLastSignAt(replied.meta)).toBe(askedIso);

    // 1 hour later: user edits waitingNote -> agentStartedAt and agentLastSignAt untouched
    advance(1 * HOUR_MS);
    const noted = core.updateItem(item.id, { waitingNote: "Fine teeth, all four blades" });
    expect(readAgentStartedAt(noted.meta)).toBe(startedIso);
    expect(readAgentLastSignAt(noted.meta)).toBe(askedIso);

    // 24 hours after human reply with no agent sign -> returned as silent, keeping agentStartedAt
    advance(24 * HOUR_MS);
    const returned = core.returnSilentAgentItems();
    expect(returned).toHaveLength(1);
    const silent = core.getItem(item.id);
    expect(silent?.waitingOn).toBe("me");
    expect(silent?.agentRef).toBe("claude-code");
    expect(readAgentStartedAt(silent?.meta ?? {})).toBe(startedIso);
    expect(readAgentLastSignAt(silent?.meta ?? {})).toBe(askedIso);
    expect(readAgentSilentSince(silent?.meta ?? {})).toBe(askedIso);

    // User clicks "Leave it" -> returns to agent, agentStartedAt & agentLastSignAt stay untouched
    advance(30 * MINUTE_MS);
    const left = core.updateItem(item.id, { waitingOn: "agent", waitingNote: null });
    expect(left.waitingOn).toBe("agent");
    expect(readAgentStartedAt(left.meta)).toBe(startedIso);
    expect(readAgentLastSignAt(left.meta)).toBe(askedIso);
    expect(readAgentSilentSince(left.meta)).toBeNull();
    expect(readAgentSilentLeftAt(left.meta)).toBe(now.toISOString());

    // Another agent taking over resets agentStartedAt to takeover time
    advance(1 * HOUR_MS);
    const takeoverIso = now.toISOString();
    const taken = core.startAgentWork({ itemId: item.id, takeover: true }, CODEX).item;
    expect(readAgentStartedAt(taken.meta)).toBe(takeoverIso);
    expect(readAgentLastSignAt(taken.meta)).toBe(takeoverIso);
    expect(taken.meta.agentActorId).toBe("codex");

    // Fresh human handoff clears agent tracking metadata until an agent actually starts
    advance(1 * HOUR_MS);
    const handed = core.handoffItemToAgent({
      itemId: item.id,
      instructions: "Start fresh on the spare blades",
    }).item;
    expect(readAgentStartedAt(handed.meta)).toBeNull();
    expect(readAgentLastSignAt(handed.meta)).toBeNull();
    expect(handed.meta.agentActorId).toBeUndefined();
  });

  it("updates agentLastSignAt on item and subtask writes by the same agent (across windows and proposals), never on reads or other actors", () => {
    const parent = core.createItem({ spaceId, title: "Sharpen the saw blades" });
    const startIso = now.toISOString();
    core.startAgentWork({ itemId: parent.id, agentRef: "feat/blades" }, CLAUDE_1);

    // Reads never advance agentLastSignAt
    advance(2 * HOUR_MS);
    core.getItem(parent.id);
    core.listItems({ spaceId });
    core.getTodaySummary();
    core.getWeeklyReview();
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(startIso);

    // Human edits and comments never advance agentLastSignAt
    core.updateItem(parent.id, { priority: "high" });
    core.createItemComment({ itemId: parent.id, kind: "note", body: "Human checking in" });
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(startIso);

    // Another agent's comment or edit never advances agentLastSignAt
    core.createItemComment({ itemId: parent.id, kind: "note", body: "Codex note" }, CODEX);
    core.updateItem(parent.id, { priority: "medium" }, CODEX);
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(startIso);

    // Second window of the SAME agent commenting updates agentLastSignAt (and keeps version stable)
    advance(1 * HOUR_MS);
    const commentIso = now.toISOString();
    const versionBeforeComment = core.getItem(parent.id)?.version;
    core.createItemComment(
      { itemId: parent.id, kind: "note", body: "Two of four blades done." },
      CLAUDE_2,
    );
    const afterComment = core.getItem(parent.id);
    expect(readAgentLastSignAt(afterComment?.meta ?? {})).toBe(commentIso);
    expect(readAgentStartedAt(afterComment?.meta ?? {})).toBe(startIso);
    expect(afterComment?.version).toBe(versionBeforeComment);

    // Creating a subtask by the same agent updates parent's agentLastSignAt
    advance(1 * HOUR_MS);
    const subCreateIso = now.toISOString();
    const sub = core.createItem({ spaceId, parentId: parent.id, title: "Blade 3" }, CLAUDE_2);
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(subCreateIso);

    // Updating a nested sub-subtask by the same agent propagates up to parent's agentLastSignAt
    advance(1 * HOUR_MS);
    const nested = core.createItem({ spaceId, parentId: sub.id, title: "File teeth" }, CLAUDE_1);
    advance(30 * MINUTE_MS);
    const nestedUpdateIso = now.toISOString();
    core.updateItem(nested.id, { completedAt: nestedUpdateIso }, CLAUDE_2);
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(nestedUpdateIso);

    // Commenting on a subtask by the same agent updates parent's agentLastSignAt
    advance(30 * MINUTE_MS);
    const subCommentIso = now.toISOString();
    core.createItemComment({ itemId: sub.id, kind: "note", body: "Balanced" }, CLAUDE_1);
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(subCommentIso);

    // Approved proposal executed on behalf of the same agent updates agentLastSignAt
    advance(30 * MINUTE_MS);
    const proposalIso = now.toISOString();
    const registry = new CommandRegistry(core);
    const proposal = core.createProposal(
      {
        spaceId,
        kind: "command",
        commandId: "items.update",
        title: "Raise priority",
        payload: { id: parent.id, priority: "urgent" },
      },
      CLAUDE_2,
    );
    core.approveProposal(proposal.id, (p, execOpts) =>
      registry.execute(p.commandId, p.payload, execOpts),
    );
    expect(readAgentLastSignAt(core.getItem(parent.id)?.meta ?? {})).toBe(proposalIso);

    // Undoing an earlier agent edit still succeeds even after agentLastSignAt moved on via comments
    const editBatch = "agent-edit-before-comment";
    advance(10 * MINUTE_MS);
    core.updateItem(parent.id, { priority: "low" }, { ...CLAUDE_1, batchId: editBatch });
    advance(10 * MINUTE_MS);
    core.createItemComment({ itemId: parent.id, kind: "note", body: "Still going" }, CLAUDE_1);
    const undone = core.undoBatch(editBatch);
    expect(undone.skipped).toEqual([]);
    expect(core.getItem(parent.id)?.priority).toBe("urgent");
  });

  it("returns silent items after 24 hours, fires alerts, and leaves unstarted handoffs, T3 chats, and active email runs alone", () => {
    const started = core.createItem({ spaceId, title: "Sharpen the saw blades" });
    const startedIso = now.toISOString();
    core.startAgentWork({ itemId: started.id }, CLAUDE_1);

    // Copied-prompt handoff where no agent ever called start_work (with and without agentRef)
    const handoffBlank = core.createItem({ spaceId, title: "Oil the hinges" });
    core.handoffItemToAgent({ itemId: handoffBlank.id, instructions: "Use machine oil" });
    const handoffNamed = core.createItem({ spaceId, title: "Check the fence" });
    core.handoffItemToAgent({
      itemId: handoffNamed.id,
      instructions: "Inspect posts",
      agentRef: "Claude Code",
    });

    // T3 Code managed chat
    updateT3Settings(core, { enabled: true });
    const t3Item = core.createItem({ spaceId, title: "Fix T3 task" });
    recordT3Start(core, {
      itemId: t3Item.id,
      chatId: "chat-91",
      project: { id: "proj-1", title: "Workshop" },
    });
    core.startAgentWork({ itemId: t3Item.id }, { ...CLAUDE_1, threadId: "t3:chat-91" });

    // Email-started agent (stays on 2-hour returnSilentEmailItems rule)
    const email: ApprovedEmail = {
      messageKey: "msg-91",
      threadKey: "thread-91",
      messageId: "<msg-91@example.com>",
      from: "Alex <alex@example.com>",
      subject: "Order bolts",
      receivedAt: now.toISOString(),
      text: "Please order M8 bolts.",
      replyText: "Please order M8 bolts.",
      attachments: [],
      url: null,
    };
    const emailItem = addEmail(core, email, { spaceId, agentSince: now.toISOString() }).item;
    expect(emailItem).not.toBeNull();
    takeEmailAgentStarts(core, { since: now.toISOString(), maxPerHour: 5 });
    if (emailItem) {
      core.startAgentWork({ itemId: emailItem.id }, CLAUDE_1);
    }

    hearAlerts(); // drain setup events

    // At 23h 59m: interactive agent is NOT returned yet
    advance(SILENT_AGENT_AFTER_MS - MINUTE_MS);
    expect(core.returnSilentAgentItems()).toEqual([]);
    expect(core.getItem(started.id)?.waitingOn).toBe("agent");

    // At 24h: interactive agent IS returned with exact note, agentRef kept, and alert fired
    advance(MINUTE_MS);
    const returned = core.returnSilentAgentItems();
    expect(returned.map((i) => i.id)).toEqual([started.id]);

    const after = core.getItem(started.id);
    expect(after).not.toBeNull();
    if (!after) return;
    expect(after.waitingOn).toBe("me");
    expect(after.agentRef).toBe("claude-code");
    expect(after.waitingNote).toBe(
      `Claude Code hasn't been heard of since ${formatSilentSince(startedIso, now)}`,
    );
    expect(isSilentAgentReturn(after)).toBe(true);
    expect(readAgentSilentSince(after.meta)).toBe(startedIso);

    // Alert fired for the silent return
    expect(hearAlerts()).toMatchObject([
      {
        topic: `item:${started.id}`,
        title: "Sharpen the saw blades",
        text: `Claude Code hasn't been heard of since ${formatSilentSince(startedIso, now)}`,
        itemId: started.id,
        spaceId,
      },
    ]);

    // Unstarted handoffs, T3 chat, and active email-agent run were NOT touched by returnSilentAgentItems
    expect(core.getItem(handoffBlank.id)?.waitingOn).toBe("agent");
    expect(core.getItem(handoffNamed.id)?.waitingOn).toBe("agent");
    expect(core.getItem(t3Item.id)?.waitingOn).toBe("agent");
    expect(emailItem).not.toBeNull();
    if (!emailItem) return;
    expect(core.getItem(emailItem.id)?.waitingOn).toBe("agent");

    // Email-agent run is still handled by returnSilentEmailItems (2h rule)
    returnSilentEmailItems(core);
    expect(core.getItem(emailItem.id)?.waitingOn).toBe("me");
    expect(core.getItem(emailItem.id)?.waitingNote).toContain("2 hours");
  });

  it("automatically reclaims a silent-returned item when the same agent writes again, but not for another agent or human", () => {
    const item = core.createItem({ spaceId, title: "Sharpen the saw blades" });
    const sub = core.createItem({ spaceId, parentId: item.id, title: "Blade 1" });
    const startedIso = now.toISOString();
    core.startAgentWork({ itemId: item.id }, CLAUDE_1);

    advance(25 * HOUR_MS);
    expect(core.returnSilentAgentItems()).toHaveLength(1);
    const silentNow = core.getItem(item.id);
    expect(silentNow && isSilentAgentReturn(silentNow)).toBe(true);

    // Another agent cannot silently reclaim or start without takeover
    core.createItemComment({ itemId: item.id, kind: "note", body: "Codex looking" }, CODEX);
    expect(core.getItem(item.id)?.waitingOn).toBe("me");
    expect(() => core.startAgentWork({ itemId: item.id }, CODEX)).toThrow(/hasn't been heard of/);

    // Human editing priority does not reclaim it either
    core.updateItem(item.id, { priority: "high" });
    expect(core.getItem(item.id)?.waitingOn).toBe("me");

    // Same agent in a SECOND window commenting on a SUBTASK automatically reclaims the parent!
    advance(1 * HOUR_MS);
    const reclaimIso = now.toISOString();
    core.createItemComment({ itemId: sub.id, kind: "note", body: "Blade 1 sharp" }, CLAUDE_2);
    const reclaimed = core.getItem(item.id);
    expect(reclaimed?.waitingOn).toBe("agent");
    expect(reclaimed?.waitingNote).toBeNull();
    expect(reclaimed?.agentRef).toBe("claude-code");
    expect(readAgentStartedAt(reclaimed?.meta ?? {})).toBe(startedIso);
    expect(readAgentLastSignAt(reclaimed?.meta ?? {})).toBe(reclaimIso);
    expect(readAgentSilentSince(reclaimed?.meta ?? {})).toBeNull();

    // Go silent again and verify direct item update by the same agent also reclaims cleanly
    advance(25 * HOUR_MS);
    expect(core.returnSilentAgentItems()).toHaveLength(1);
    advance(10 * MINUTE_MS);
    const directReclaimIso = now.toISOString();
    core.updateItem(item.id, { description: "Blades 1 and 2 done." }, CLAUDE_2);
    const afterDirect = core.getItem(item.id);
    expect(afterDirect?.waitingOn).toBe("agent");
    expect(afterDirect?.waitingNote).toBeNull();
    expect(readAgentStartedAt(afterDirect?.meta ?? {})).toBe(startedIso);
    expect(readAgentLastSignAt(afterDirect?.meta ?? {})).toBe(directReclaimIso);
    expect(readAgentSilentSince(afterDirect?.meta ?? {})).toBeNull();

    // Clarifying comment on an open question (waitingOn="me" WITHOUT agentSilentSince) must NOT reclaim!
    core.askHuman({ itemId: item.id, question: "Need spare oil?" }, CLAUDE_1);
    core.createItemComment({ itemId: item.id, kind: "note", body: "Either brand works" }, CLAUDE_1);
    expect(core.getItem(item.id)?.waitingOn).toBe("me");
  });

  it("supports Leave it and Take back with full Undo and prevents immediate bounce-back on Leave it", () => {
    const item = core.createItem({ spaceId, title: "Sharpen the saw blades" });
    const startedIso = now.toISOString();
    core.startAgentWork({ itemId: item.id }, CLAUDE_1);

    advance(25 * HOUR_MS);
    core.returnSilentAgentItems();
    const silentNote = core.getItem(item.id)?.waitingNote;
    expect(silentNote).toContain("Claude Code hasn't been heard of since");

    // Leave it immediately returns the item to waitingOn="agent" and bumps the silence window
    const leaveBatch = "leave-it-batch";
    core.updateItem(item.id, { waitingOn: "agent", waitingNote: null }, { batchId: leaveBatch });
    expect(core.getItem(item.id)?.waitingOn).toBe("agent");
    expect(readAgentStartedAt(core.getItem(item.id)?.meta ?? {})).toBe(startedIso);
    expect(readAgentLastSignAt(core.getItem(item.id)?.meta ?? {})).toBe(startedIso);

    // Next 5-minute tick (and even 23 hours later) does NOT bounce it back!
    advance(23 * HOUR_MS);
    expect(core.returnSilentAgentItems()).toEqual([]);
    expect(core.getItem(item.id)?.waitingOn).toBe("agent");

    // Undo on Leave it puts it right back into Needs me with its silent note & marker
    core.undoBatch(leaveBatch);
    const afterUndoLeave = core.getItem(item.id);
    expect(afterUndoLeave?.waitingOn).toBe("me");
    expect(afterUndoLeave?.waitingNote).toBe(silentNote);
    expect(afterUndoLeave && isSilentAgentReturn(afterUndoLeave)).toBe(true);

    // Take back clears waitingOn, agentRef, and all agent tracking metadata, and Undo restores all
    const takeBatch = "take-back-batch";
    core.updateItem(
      item.id,
      { waitingOn: null, waitingNote: null, agentRef: null },
      { batchId: takeBatch },
    );
    const takenBack = core.getItem(item.id);
    expect(takenBack?.waitingOn).toBeNull();
    expect(takenBack?.agentRef).toBeNull();
    expect(readAgentStartedAt(takenBack?.meta ?? {})).toBeNull();
    expect(readAgentLastSignAt(takenBack?.meta ?? {})).toBeNull();
    expect(readAgentSilentSince(takenBack?.meta ?? {})).toBeNull();

    core.undoBatch(takeBatch);
    const afterUndoTake = core.getItem(item.id);
    expect(afterUndoTake?.waitingOn).toBe("me");
    expect(afterUndoTake?.agentRef).toBe("claude-code");
    expect(afterUndoTake?.waitingNote).toBe(silentNote);
    expect(afterUndoTake && isSilentAgentReturn(afterUndoTake)).toBe(true);
    expect(readAgentStartedAt(afterUndoTake?.meta ?? {})).toBe(startedIso);
  });

  it("surfaces silent agent items in Weekly review after 3 days (whether returned, not yet ticked, or left with agent) and never carries agent meta to repeating occurrences", () => {
    const item = core.createItem({
      spaceId,
      title: "Sharpen the saw blades",
      scheduledFor: "2026-12-25",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    core.startAgentWork({ itemId: item.id }, CLAUDE_1);

    // 12 hours later (< 24h): not stuck, not in needsMe
    advance(12 * HOUR_MS);
    let review = core.getWeeklyReview();
    expect(review.needsMe).toEqual([]);
    expect(review.stuck.items).toEqual([]);

    // 3 days later (Mon Dec 28) BEFORE scheduler runs: appears in stuck so Weekly review never says "nothing is stuck"
    advance(60 * HOUR_MS);
    review = core.getWeeklyReview();
    expect(review.stuck.items.map(({ item: it }) => it.id)).toEqual([item.id]);

    // After scheduler runs: moves to needsMe (still non-empty Weekly review)
    core.returnSilentAgentItems();
    review = core.getWeeklyReview();
    expect(review.needsMe.map((it) => it.id)).toEqual([item.id]);
    expect(review.stuck.items).toEqual([]);

    // After user clicks "Leave it": still appears in stuck while agent remains silent!
    core.updateItem(item.id, { waitingOn: "agent", waitingNote: null });
    review = core.getWeeklyReview();
    expect(review.needsMe).toEqual([]);
    expect(review.stuck.items.map(({ item: it }) => it.id)).toEqual([item.id]);

    // Once the agent writes a fresh sign of life, it is no longer stuck
    core.createItemComment({ itemId: item.id, kind: "note", body: "Working again" }, CLAUDE_1);
    review = core.getWeeklyReview();
    expect(review.stuck.items).toEqual([]);

    // Completing the repeating item clears agent tracking meta and never carries it onto the next occurrence
    core.updateItem(item.id, { completedAt: now.toISOString() });
    const allItems = core.listItems({ spaceId, includeCompleted: true });
    const nextRound = allItems.find((it) => it.id !== item.id);
    expect(nextRound).toBeDefined();
    expect(readAgentStartedAt(nextRound?.meta ?? {})).toBeNull();
    expect(readAgentLastSignAt(nextRound?.meta ?? {})).toBeNull();
    expect(nextRound?.meta.agentActorId).toBeUndefined();
    expect(readAgentSilentSince(nextRound?.meta ?? {})).toBeNull();
  });

  it("detects waitingOn cleared to null after an email-agent run so later MCP runs use the 24h timeout instead of 2h", () => {
    const email: ApprovedEmail = {
      messageKey: "msg-clear-null",
      threadKey: "thread-clear-null",
      messageId: "<msg-clear-null@example.com>",
      from: "Alex <alex@example.com>",
      subject: "Audit supplier list",
      receivedAt: now.toISOString(),
      text: "Check the supplier sheet.",
      replyText: "Check the supplier sheet.",
      attachments: [],
      url: null,
    };
    const emailItem = addEmail(core, email, { spaceId, agentSince: now.toISOString() }).item;
    expect(emailItem).not.toBeNull();
    if (!emailItem) return;

    // 1. Email agent starts on the item
    expect(takeEmailAgentStarts(core, { since: now.toISOString(), maxPerHour: 5 })).toHaveLength(1);
    advance(15 * MINUTE_MS);

    // 2. Email agent finishes by clearing waitingOn to null (or human clears waitingOn to null)
    core.updateItem(emailItem.id, { waitingOn: null, waitingNote: null });
    advance(15 * MINUTE_MS);

    // 3. Later, an interactive MCP agent takes the item on
    core.startAgentWork({ itemId: emailItem.id }, CLAUDE_1);

    // After 3 hours: returnSilentEmailItems must NOT prematurely return the interactive MCP run!
    advance(3 * HOUR_MS);
    returnSilentEmailItems(core);
    expect(core.getItem(emailItem.id)?.waitingOn).toBe("agent");

    // After 24 hours total: returnSilentAgentItems DOES return it (waitingOn=null transition ended the email run)
    advance(21 * HOUR_MS);
    const returned = core.returnSilentAgentItems();
    expect(returned.map((i) => i.id)).toEqual([emailItem.id]);
    expect(core.getItem(emailItem.id)?.waitingOn).toBe("me");
    expect(core.getItem(emailItem.id)?.waitingNote).toContain("Claude Code hasn't been heard of");
  });

  it("respects per_space Agents scope for No-Space items in returnSilentAgentItems and Weekly review", () => {
    const noSpaceItem = core.createItem({ spaceId: null, title: "Untriaged MCP task" });
    core.startAgentWork({ itemId: noSpaceItem.id }, CLAUDE_1);

    // Switch Agents to per_space and enable only Workshop
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId, enabled: true });

    // After 3 days: returnSilentAgentItems must skip the No-Space item, and Weekly review must not surface it as an active silent agent item
    advance(72 * HOUR_MS);
    expect(core.returnSilentAgentItems()).toEqual([]);
    expect(core.getItem(noSpaceItem.id)?.waitingOn).toBe("agent");
    expect(core.getWeeklyReview().stuck.items.map(({ item }) => item.id)).not.toContain(
      noSpaceItem.id,
    );
  });

  it("allows undoing Leave-it after in-place agentSilentLeftAt removal and preserves newer agentLastSignAt on meta Undo", () => {
    const item = core.createItem({ spaceId, title: "Build the bookshelf" });
    core.startAgentWork({ itemId: item.id }, CLAUDE_1);

    // Trigger silent return after 24h, then user clicks "Leave it" (records meta.agentSilentLeftAt)
    advance(25 * HOUR_MS);
    expect(core.returnSilentAgentItems().map((i) => i.id)).toEqual([item.id]);
    advance(15 * MINUTE_MS);
    const leaveBatch = "leave-it-batch";
    const left = core.updateItem(
      item.id,
      { waitingOn: "agent", waitingNote: null },
      { batchId: leaveBatch },
    );
    expect(readAgentSilentLeftAt(left.meta)).toBe(now.toISOString());

    // Agent shows a sign of life via comment -> touchAgentLastSignInPlace strips agentSilentLeftAt
    // and advances agentLastSignAt WITHOUT writing an event_log row
    advance(30 * MINUTE_MS);
    const signIso = now.toISOString();
    core.createItemComment({ itemId: item.id, kind: "note", body: "Back on it" }, CLAUDE_1);
    const afterSign = core.getItem(item.id);
    expect(readAgentSilentLeftAt(afterSign?.meta ?? {})).toBeNull();
    expect(readAgentLastSignAt(afterSign?.meta ?? {})).toBe(signIso);

    // 1) Undoing a link edit recorded BEFORE the agent's sign-of-life preserves newer agentLastSignAt!
    const linkBatch = "add-link-batch";
    core.updateItem(
      item.id,
      { addLinks: [{ url: "https://example.com/spec", title: "Spec" }] },
      { batchId: linkBatch },
    );
    advance(20 * MINUTE_MS);
    const newerSignIso = now.toISOString();
    core.createItemComment({ itemId: item.id, kind: "note", body: "Reading spec" }, CLAUDE_1);
    expect(readAgentLastSignAt(core.getItem(item.id)?.meta ?? {})).toBe(newerSignIso);

    const undoneLink = core.undoBatch(linkBatch);
    expect(undoneLink.skipped).toEqual([]);
    const afterLinkUndo = core.getItem(item.id);
    expect(afterLinkUndo?.meta.links).toBeUndefined();
    expect(readAgentLastSignAt(afterLinkUndo?.meta ?? {})).toBe(newerSignIso);

    // 2) Undoing Leave-it ALSO succeeds (normalizeMetaForUndoCompare ignores agentSilentLeftAt)
    //    and preserves the newer agentLastSignAt while returning the item to waitingOn="me"!
    const undoneLeave = core.undoBatch(leaveBatch);
    expect(undoneLeave.skipped).toEqual([]);
    const afterLeaveUndo = core.getItem(item.id);
    expect(afterLeaveUndo?.waitingOn).toBe("me");
    expect(readAgentLastSignAt(afterLeaveUndo?.meta ?? {})).toBe(newerSignIso);
  });
});
