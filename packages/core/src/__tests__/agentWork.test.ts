import {
  type Actor,
  readHandedIn,
  readOpenQuestions,
  readSuggestedAnswers,
} from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import type { MutationOptions } from "../context.ts";
import { listWaitingReplies, takeReply } from "../t3.ts";
import { updateT3Settings } from "../t3Settings.ts";

const TAKEN = /has been working on/;

describe("work of agents", () => {
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    core.completeOnboarding({ presetId: "builder_pm" });
    spaceId = core.createSpace({ name: "Website" }).space.id;
  });

  afterEach(() => core.close());

  /** An agent in one chat. The same agent can have several. */
  const agent = (id: string, chat: string): MutationOptions & { actor: Actor } => ({
    actor: { type: "agent", id },
    threadId: `${id}/${chat}`,
  });
  const claude = agent("claude-code", "1");
  const otherClaude = agent("claude-code", "2");
  const codex = agent("codex", "1");

  const addItem = (title = "Fix the gate") => core.createItem({ spaceId, title });
  const start = (
    itemId: string,
    options: MutationOptions,
    input: { agentRef?: string; note?: string; takeover?: boolean } = {},
  ) => core.startAgentWork({ itemId, ...input }, options).item;

  describe("taking an item on", () => {
    it("shows who has it, and moves it to In Progress", () => {
      const item = addItem();
      const started = start(item.id, claude);
      const status = core.listStatuses(spaceId).find(({ id }) => id === started.statusId);
      expect(status?.group).toBe("in_progress");
      expect(started).toMatchObject({
        waitingOn: "agent",
        waitingNote: null,
        agentRef: "claude-code",
      });
      expect(core.listItemComments(item.id)).toMatchObject([
        { kind: "handoff", body: "Started work", actorId: "claude-code" },
      ]);
    });

    it("is refused while another agent or another chat of the same one works on it", () => {
      const item = addItem();
      start(item.id, claude, { note: "Looking at the hinge" });
      expect(() => start(item.id, codex)).toThrow(TAKEN);
      expect(() => start(item.id, otherClaude)).toThrow(/^Claude Code has been working on "Fix/);
      // The one that has it can go on, and its note stays
      expect(start(item.id, claude).waitingNote).toBe("Looking at the hinge");

      expect(start(item.id, codex, { takeover: true }).agentRef).toBe("codex");
      expect(() => start(item.id, claude)).toThrow(TAKEN);
    });

    it("lets an agent go on in the chat or branch it named, also after a restart", () => {
      const item = addItem();
      const agentRef = "https://example.com/chats/1";
      start(item.id, claude, { agentRef });
      expect(() => start(item.id, otherClaude)).toThrow(TAKEN);
      expect(start(item.id, otherClaude, { agentRef }).agentRef).toBe(agentRef);
      // Its name is no proof, because all its chats have that
      const second = addItem();
      start(second.id, claude, { agentRef: "claude-code" });
      expect(() => start(second.id, otherClaude, { agentRef: "claude-code" })).toThrow(TAKEN);
    });

    it("is free again once the user hands it over, or once the start is undone", () => {
      const item = addItem();
      start(item.id, claude);
      core.updateItem(item.id, { waitingOn: "me" });
      core.updateItem(item.id, { waitingOn: "agent" });
      expect(start(item.id, codex).agentRef).toBe("codex");

      core.handoffItemToAgent({ itemId: item.id, instructions: "Paint it too" });
      expect(core.getItem(item.id)?.agentRef).toBeNull();
      expect(start(item.id, claude)).toMatchObject({
        agentRef: "claude-code",
        waitingNote: "Paint it too",
      });

      const undone = addItem();
      const { batchId } = core.startAgentWork({ itemId: undone.id }, claude);
      core.undoBatch(batchId, claude);
      expect(start(undone.id, codex).agentRef).toBe("codex");
    });

    it("is up to the agent that the user named, but a branch or a chat names none", () => {
      const item = addItem();
      core.handoffItemToAgent({ itemId: item.id, instructions: "Fix it", agentRef: "Codex" });
      expect(() => start(item.id, claude)).toThrow('The user gave "Fix the gate" to Codex.');
      expect(start(item.id, codex).agentRef).toBe("codex");

      const branch = addItem();
      core.handoffItemToAgent({ itemId: branch.id, instructions: "Go on", agentRef: "fix/gate" });
      expect(start(branch.id, claude).agentRef).toBe("fix/gate");
    });

    it("leaves alone what waits for the answer to another chat's question", () => {
      const item = addItem();
      start(item.id, claude);
      core.askHuman({ itemId: item.id, question: "Which color?" }, claude);
      expect(() => start(item.id, otherClaude)).toThrow(/question from Claude Code/);
      core.replyToItem({ itemId: item.id, body: "Green", handback: "agent" });
      // Whoever comes first, because the chat that asked may be gone
      start(item.id, otherClaude);
      expect(() => start(item.id, claude)).toThrow(TAKEN);

      const second = addItem();
      core.askHuman({ itemId: second.id, question: "Which color?" }, claude);
      // The user may have answered in the chat
      expect(start(second.id, claude)).toMatchObject({ waitingOn: "agent", waitingNote: null });
    });

    it("leaves alone what waits for the user's review, unless takeover is passed", () => {
      const item = addItem();
      start(item.id, claude);
      core.finishAgentWork({ itemId: item.id, summary: "Painted it green" }, claude);
      expect(() => start(item.id, otherClaude)).toThrow(
        /"Fix the gate" waits for the user to check work from Claude Code\. Pass takeover: true/,
      );
      expect(() => start(item.id, codex)).toThrow(/check work from Claude Code/);

      // The same chat can resume if the user asked for changes in the chat
      expect(start(item.id, claude)).toMatchObject({ waitingOn: "agent", agentRef: "claude-code" });

      // Another agent can take over only with takeover: true
      core.finishAgentWork({ itemId: item.id, summary: "Fixed the trim" }, claude);
      expect(start(item.id, codex, { takeover: true })).toMatchObject({
        waitingOn: "agent",
        agentRef: "codex",
      });

      // Even an item marked ready for review without a handoff comment is protected
      const legacy = addItem("Legacy review");
      core.updateItem(legacy.id, {
        waitingOn: "me",
        waitingNote: "Review ready: Done earlier",
      });
      expect(() => start(legacy.id, codex)).toThrow(
        /"Legacy review" waits for the user to check work\. Pass takeover: true/,
      );
      expect(start(legacy.id, codex, { takeover: true }).waitingOn).toBe("agent");
    });

    it("doesn't repeat Started work when the same session calls start_work again", () => {
      const item = addItem();
      const first = core.startAgentWork({ itemId: item.id }, claude);
      const second = core.startAgentWork({ itemId: item.id }, claude);
      expect(second.comment.id).toBe(first.comment.id);
      expect(core.listItemComments(item.id)).toHaveLength(1);

      // Same explicit note isn't repeated either, while a new note adds a comment
      const third = core.startAgentWork({ itemId: item.id, note: "Checking hinges" }, claude);
      expect(core.listItemComments(item.id)).toHaveLength(2);
      const fourth = core.startAgentWork({ itemId: item.id, note: "Checking hinges" }, claude);
      expect(fourth.comment.id).toBe(third.comment.id);
      expect(core.listItemComments(item.id)).toHaveLength(2);
      const fifth = core.startAgentWork({ itemId: item.id }, claude);
      expect(fifth.comment.id).toBe(third.comment.id);
      expect(core.listItemComments(item.id)).toHaveLength(2);
    });

    it("says what blocks an item, and refuses one that is done", () => {
      const blocker = addItem("Buy hinges");
      const item = core.createItem({ spaceId, title: "Hang it", blockedByIds: [blocker.id] });
      expect(() => start(item.id, claude)).toThrow(
        `"Hang it" is blocked by "Buy hinges" (${blocker.id}).`,
      );
      expect(core.getItem(item.id)?.waitingOn).toBeNull();
      core.updateItem(blocker.id, { completedAt: core.nowIso() });
      start(item.id, claude);
      expect(() => start(blocker.id, claude)).toThrow(/Reopen it first/);
    });
  });

  describe("asking the user", () => {
    it("checks who has the item, and says who asks when the owner or a free agent asks", () => {
      const item = addItem();
      start(item.id, claude);
      expect(() =>
        core.askHuman({ itemId: item.id, question: "Which color?" }, otherClaude),
      ).toThrow(/Claude Code has been working on "Fix the gate".*Start work with takeover: true/);
      expect(() => core.askHuman({ itemId: item.id, question: "Which color?" }, codex)).toThrow(
        TAKEN,
      );
      expect(core.getItem(item.id)).toMatchObject({ waitingOn: "agent", agentRef: "claude-code" });

      const asked = core.askHuman(
        { itemId: item.id, question: "Which color?", details: "Green or red" },
        claude,
      );
      expect(asked).toMatchObject({
        waitingOn: "me",
        waitingNote: "Which color?",
        agentRef: "claude-code",
      });
      expect(core.listItemComments(item.id).at(-1)).toMatchObject({
        kind: "question",
        body: "Which color?\n\nGreen or red",
      });
      // Another chat cannot overwrite the open question either
      expect(() => core.askHuman({ itemId: item.id, question: "Another?" }, codex)).toThrow(
        /question from Claude Code/,
      );

      // After taking over, the new owner can ask
      start(item.id, codex, { takeover: true });
      expect(core.askHuman({ itemId: item.id, question: "Blue instead?" }, codex)).toMatchObject({
        waitingOn: "me",
        waitingNote: "Blue instead?",
        agentRef: "codex",
      });

      const askedNew = core.askHuman({ title: "Paint", question: "Which color?" }, claude);
      expect(askedNew).toMatchObject({
        title: "Paint",
        spaceId: core.peekDefaultSpaceId(),
        agentRef: "claude-code",
        source: "agent",
      });
    });

    it("can come with answers, for as long as the item waits with that question", () => {
      const { id: itemId } = addItem();
      const answers = () => {
        const item = core.getItem(itemId);
        return item && readSuggestedAnswers(item).map(({ text }) => text);
      };
      const colors = ["Green", "Red"];
      const links = [{ id: "plan", url: "https://example.com/plan", kind: "url" }];
      core.updateItem(itemId, { meta: { links } });
      core.askHuman({ itemId, question: "Which color?", answers: colors }, claude);
      expect(answers()).toEqual(colors);
      const { batchId } = core.replyToItem({ itemId, body: "Green", handback: "agent" });
      expect(answers()).toEqual([]);
      core.undoBatch(batchId);
      expect(answers()).toEqual(colors);

      // Once answered, a new question replaces the old suggested answers
      core.replyToItem({ itemId, body: "Green", handback: "agent" });
      core.askHuman({ itemId, question: "When?", answers: ["Today"] }, claude);
      expect(answers()).toEqual(["Today"]);
      core.updateItem(itemId, { waitingOn: "agent" });
      expect(answers(), "the user has given it to an agent").toEqual([]);
      core.updateItem(itemId, { waitingOn: "me" });
      expect(answers(), "and has taken it back").toEqual(["Today"]);
      core.finishAgentWork({ itemId, summary: "Painted it" }, claude);
      expect(answers()).toEqual([]);
      core.askHuman({ itemId, question: "Which color?" }, claude);
      expect(answers(), "it has suggested none this time").toEqual([]);
      expect(core.getItem(itemId)?.meta).toMatchObject({
        links,
        waitingSince: expect.any(String),
      });
      expect(core.getItem(itemId)?.meta.answers).toBeUndefined();

      const asked = core.askHuman({ title: "Paint", question: "Now?", answers: ["Yes"] }, claude);
      expect(readSuggestedAnswers(asked)).toEqual([{ text: "Yes", isRecommended: false }]);
    });

    it("keeps multiple consecutive open questions and their choices until each is answered (#61)", () => {
      const { id: itemId } = addItem("Prune the roses");
      start(itemId, claude);

      const first = core.askHuman(
        {
          itemId,
          question: "Cut them back to knee height?",
          answers: ["Yes (Recommended)", "No"],
        },
        claude,
      );
      expect(readOpenQuestions(first)).toEqual([]);
      expect(readSuggestedAnswers(first)).toEqual([
        { text: "Yes", isRecommended: true },
        { text: "No", isRecommended: false },
      ]);

      // Second consecutive question keeps both questions and Q1's suggested answers
      const second = core.askHuman(
        {
          itemId,
          question: "And the climbing rose on the shed?",
          answers: ["Trim it", "Leave it"],
        },
        claude,
      );
      expect(second.waitingOn).toBe("me");
      expect(second.waitingNote).toBe(
        "Cut them back to knee height? · And the climbing rose on the shed?",
      );
      const open = readOpenQuestions(second);
      expect(open).toHaveLength(2);
      expect(open[0]).toMatchObject({
        question: "Cut them back to knee height?",
        answers: [
          { text: "Yes", isRecommended: true },
          { text: "No", isRecommended: false },
        ],
      });
      expect(open[1]).toMatchObject({
        question: "And the climbing rose on the shed?",
        answers: [
          { text: "Trim it", isRecommended: false },
          { text: "Leave it", isRecommended: false },
        ],
      });
      // Single-question helper stays empty while multiple questions are open
      expect(readSuggestedAnswers(second)).toEqual([]);

      // Answering Q1 records Q1's quoted answer and leaves Q2 open in Needs me
      const q1Id = open[0]?.id;
      if (!q1Id) throw new Error("Expected first open question");
      const ans1 = core.replyToItem({
        itemId,
        body: "Yes",
        questionId: q1Id,
        handback: "agent",
      });
      expect(ans1.remainingQuestions).toBe(1);
      expect(ans1.item.waitingOn).toBe("me");
      expect(ans1.item.waitingNote).toBe("And the climbing rose on the shed?");
      expect(readOpenQuestions(ans1.item)).toEqual([]);
      expect(readSuggestedAnswers(ans1.item)).toEqual([
        { text: "Trim it", isRecommended: false },
        { text: "Leave it", isRecommended: false },
      ]);
      expect(ans1.comment.body).toBe("> Cut them back to knee height?\n\nYes");

      // While Q2 is still open, another chat still cannot take or clear the item
      expect(() => core.updateItem(itemId, { waitingOn: null }, otherClaude)).toThrow(
        /question from Claude Code/,
      );
      expect(() => start(itemId, codex)).toThrow(/question from Claude Code/);

      // Undo on Q1 restores both questions and their answers cleanly
      core.undoBatch(ans1.batchId);
      const restored = core.getItem(itemId);
      if (!restored) throw new Error("Expected restored item");
      const restoredOpen = readOpenQuestions(restored);
      expect(restoredOpen).toHaveLength(2);
      expect(restored.waitingNote).toBe(
        "Cut them back to knee height? · And the climbing rose on the shed?",
      );

      // Re-answer Q1, then answer Q2 -> hands back to agent with both answers visible in briefing/wait
      const reAns1 = core.replyToItem({
        itemId,
        body: "Yes",
        questionId: restoredOpen[0]?.id,
        handback: "agent",
      });
      expect(reAns1.remainingQuestions).toBe(1);
      const ans2 = core.replyToItem({
        itemId,
        body: "Leave it",
        handback: "agent",
      });
      expect(ans2.remainingQuestions).toBeUndefined();
      expect(ans2.item.waitingOn).toBe("agent");
      expect(ans2.comment.body).toBe("> And the climbing rose on the shed?\n\nLeave it");

      const latest = core.getLatestUserAnswerForItem(itemId);
      expect(latest).toMatchObject({
        kind: "answer",
        question: "Cut them back to knee height? · And the climbing rose on the shed?",
        answer:
          "> Cut them back to knee height?\n\nYes\n\n> And the climbing rose on the shed?\n\nLeave it",
      });
      const answeredList = core.listAnsweredByUser({ agentKey: "codex" });
      expect(answeredList).toContainEqual(
        expect.objectContaining({
          itemId,
          answer:
            "> Cut them back to knee height?\n\nYes\n\n> And the climbing rose on the shed?\n\nLeave it",
        }),
      );
    });

    it("bundles partial answers into one T3 delivery only after all open questions are answered (#61)", () => {
      updateT3Settings(core, {
        enabled: true,
        model: { provider: "codex", model: "gpt-5", options: [] },
      });
      const t3Chat: MutationOptions = {
        actor: { type: "agent", id: "claude-code" },
        threadId: "t3:chat-roses",
      };
      const { id: itemId } = addItem("Prune the roses");
      start(itemId, t3Chat);
      core.askHuman(
        { itemId, question: "Cut them back to knee height?", answers: ["Yes", "No"] },
        t3Chat,
      );
      const two = core.askHuman({ itemId, question: "And the climbing rose on the shed?" }, t3Chat);
      const [q1] = readOpenQuestions(two);
      if (!q1) throw new Error("Expected first open question");

      // Answering Q1 leaves Q2 open and queues nothing to T3 yet
      core.replyToItem({ itemId, body: "Yes", questionId: q1.id, handback: "agent" });
      expect(listWaitingReplies(core)).toEqual([]);

      // Answering Q2 hands back and bundles both answers into one T3 message
      core.replyToItem({ itemId, body: "Leave it alone", handback: "agent" });
      const queued = listWaitingReplies(core);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.body).toBe(
        "> Cut them back to knee height?\n\nYes\n\n> And the climbing rose on the shed?\n\nLeave it alone",
      );
      const sent = takeReply(core);
      expect(sent?.chatId).toBe("chat-roses");
      expect(sent?.body).toBe(
        "> Cut them back to knee height?\n\nYes\n\n> And the climbing rose on the shed?\n\nLeave it alone",
      );
      expect(listWaitingReplies(core)).toEqual([]);
    });

    it("has only answers that people can read and tell apart", () => {
      const read = (...options: unknown[]) =>
        readSuggestedAnswers({
          waitingOn: "me",
          waitingNote: "Which color?",
          meta: { answers: { to: "Which color?", options } },
        });
      expect(
        read(" Green\n paint (Recommended) ", "Red", "Red (recommended)", "Green paint"),
      ).toEqual([
        { text: "Green paint", isRecommended: true },
        { text: "Red", isRecommended: false },
      ]);
      expect(read("", "(Recommended)", 7, null, "x".repeat(101))).toEqual([]);
      expect(read("1", "2", "3", "4", "5", "6")).toHaveLength(5);
      const nothing = { waitingOn: "me", waitingNote: null };
      for (const answers of [undefined, null, "Red", { options: ["Red"] }, { to: null }]) {
        expect(readSuggestedAnswers({ ...nothing, meta: { answers } })).toEqual([]);
      }
    });

    it("isn't possible about something that is done, where nobody would see it", () => {
      const item = addItem();
      core.updateItem(item.id, { completedAt: core.nowIso() });
      expect(() => core.askHuman({ itemId: item.id, question: "Which color?" }, claude)).toThrow(
        /Reopen it first/,
      );
    });
  });

  describe("asking for approval", () => {
    it("makes one request of the same thing asked twice", () => {
      const item = addItem();
      const ask = (options: MutationOptions, more: { note?: string; tainted?: boolean } = {}) => {
        const { note, tainted } = more;
        const payload = { id: item.id, ...(note ? { title: note } : {}) };
        const input = { kind: "command", commandId: "items.delete", title: "Delete it", payload };
        return core.submitProposal({ ...input, spaceId, tainted }, () => null, options).proposal;
      };
      const first = ask(claude);
      expect(ask(otherClaude).id).toBe(first.id);
      expect(ask(codex).id).not.toBe(first.id);
      expect(ask(claude, { note: "Other" }).id).not.toBe(first.id);
      // The user has to know that it comes from outside
      expect(ask(claude, { tainted: true })).toMatchObject({ tainted: true });

      core.rejectProposal(first.id);
      expect(ask(claude).id).not.toBe(first.id);
    });
  });

  describe("handing in work", () => {
    it("refuses another agent or chat from handing in an item someone else owns", () => {
      const item = addItem();
      start(item.id, claude);
      expect(() =>
        core.finishAgentWork({ itemId: item.id, summary: "Done by someone else" }, otherClaude),
      ).toThrow(/Claude Code has been working on "Fix the gate".*Start work with takeover: true/);
      expect(() =>
        core.finishAgentWork({ itemId: item.id, summary: "Done", needsReview: false }, codex),
      ).toThrow(TAKEN);
      expect(core.getItem(item.id)).toMatchObject({
        waitingOn: "agent",
        agentRef: "claude-code",
        completedAt: null,
      });

      // Also refuses handing in over another chat's open question or review-ready handoff
      core.askHuman({ itemId: item.id, question: "Ready to ship?" }, claude);
      expect(() => core.finishAgentWork({ itemId: item.id, summary: "Shipped" }, codex)).toThrow(
        /question from Claude Code/,
      );

      const finished = core.finishAgentWork({ itemId: item.id, summary: "Fixed it" }, claude);
      expect(finished.waitingOn).toBe("me");
      expect(() =>
        core.finishAgentWork({ itemId: item.id, summary: "Hijacked" }, otherClaude),
      ).toThrow(/check work from Claude Code/);
      expect(() => core.askHuman({ itemId: item.id, question: "Hijack question?" }, codex)).toThrow(
        /check work from Claude Code/,
      );

      // Refuses handing in an item the user explicitly handed to another agent
      const named = addItem("Paint fence");
      core.handoffItemToAgent({ itemId: named.id, instructions: "Paint it", agentRef: "Codex" });
      expect(() => core.finishAgentWork({ itemId: named.id, summary: "Painted" }, claude)).toThrow(
        'The user gave "Paint fence" to Codex.',
      );
    });

    it("keeps waitingSince at the question or handoff time when other fields change", () => {
      let now = "2026-12-25T10:00:00.000Z";
      const timed = new B4WorkCore(":memory:", { clock: () => new Date(now) });
      try {
        timed.completeOnboarding({ presetId: "builder_pm" });
        const timedSpace = timed.createSpace({ name: "Website" }).space.id;
        const item = timed.createItem({ spaceId: timedSpace, title: "Fix the gate" });

        now = "2026-12-25T10:15:00.000Z";
        const asked = timed.askHuman({ itemId: item.id, question: "Which color?" }, claude);
        expect(asked.meta.waitingSince).toBe("2026-12-25T10:15:00.000Z");

        // Changing priority updates updatedAt but preserves when the agent asked
        now = "2026-12-25T11:30:00.000Z";
        const reprioritized = timed.updateItem(item.id, { priority: "high" });
        expect(reprioritized.updatedAt).toBe("2026-12-25T11:30:00.000Z");
        expect(reprioritized.meta.waitingSince).toBe("2026-12-25T10:15:00.000Z");

        // Handing in updates waitingSince to the handoff time, and keeps it across edits
        now = "2026-12-25T12:00:00.000Z";
        const handedIn = timed.finishAgentWork(
          { itemId: item.id, summary: "Painted it green" },
          claude,
        );
        expect(handedIn.meta.waitingSince).toBe("2026-12-25T12:00:00.000Z");

        now = "2026-12-25T12:45:00.000Z";
        const edited = timed.updateItem(item.id, { title: "Fix the front gate" });
        expect(edited.updatedAt).toBe("2026-12-25T12:45:00.000Z");
        expect(edited.meta.waitingSince).toBe("2026-12-25T12:00:00.000Z");

        // Updating waitingOn/waitingNote while spreading existing.meta still refreshes waitingSince
        now = "2026-12-25T13:10:00.000Z";
        const spreadWait = timed.updateItem(item.id, {
          waitingOn: "agent",
          waitingNote: "Check again",
          meta: { ...edited.meta, customFlag: true },
        });
        expect(spreadWait.meta.waitingSince).toBe("2026-12-25T13:10:00.000Z");
        expect(spreadWait.meta.customFlag).toBe(true);

        // finishAgentWork with needsReview: false + addLinks clears waitingSince even though meta spreads existing.meta
        now = "2026-12-25T13:20:00.000Z";
        const completedWithLink = timed.finishAgentWork(
          {
            itemId: item.id,
            summary: "Merged PR",
            needsReview: false,
            addLinks: [{ url: "https://github.com/example/gate/pull/9" }],
          },
          claude,
        );
        expect(completedWithLink.waitingOn).toBeNull();
        expect(completedWithLink.meta.waitingSince).toBeUndefined();
        expect(completedWithLink.meta.links).toMatchObject([
          { url: "https://github.com/example/gate/pull/9" },
        ]);

        // Clearing waitingOn directly also clears waitingSince
        now = "2026-12-25T13:30:00.000Z";
        const reopened = timed.updateItem(item.id, { completedAt: null, waitingOn: "me" });
        expect(reopened.meta.waitingSince).toBe("2026-12-25T13:30:00.000Z");
        const done = timed.updateItem(item.id, { waitingOn: null, waitingNote: null });
        expect(done.meta.waitingSince).toBeUndefined();
      } finally {
        timed.close();
      }
    });

    it("asks the user to look at it, or marks it done", () => {
      const item = addItem();
      const summary = "x".repeat(500);
      const finished = core.finishAgentWork({ itemId: item.id, summary }, claude);
      expect(finished).toMatchObject({ waitingOn: "me", agentRef: "claude-code" });
      expect(finished.waitingNote).toMatch(/^Ready to check: x+…$/);
      expect(finished.waitingNote).toHaveLength(500);
      expect(core.listItemComments(item.id).at(-1)?.body).toBe(summary);

      expect(
        core.finishAgentWork({ itemId: item.id, summary: "Done", needsReview: false }, claude),
      ).toMatchObject({ waitingOn: null, waitingNote: null, completedAt: expect.any(String) });
    });

    it("is known by the words that B4Work used until version 1.7, too", () => {
      const waiting = { waitingOn: "me", waitingNote: "Review ready: Fixed" };
      expect(readHandedIn(waiting)).toBe("Fixed");
      expect(readHandedIn({ ...waiting, waitingNote: "Ready to check: Fixed" })).toBe("Fixed");
      expect(readHandedIn({ ...waiting, waitingNote: "Review it" })).toBeNull();
      expect(readHandedIn({ ...waiting, waitingOn: "agent" })).toBeNull();
    });

    it("keeps an item done that the user has closed already", () => {
      const item = addItem();
      start(item.id, claude);
      const { completedAt } = core.updateItem(item.id, { completedAt: core.nowIso() });
      const finished = core.finishAgentWork(
        {
          itemId: item.id,
          summary: "Fixed",
          addLinks: [{ url: "https://github.com/example/gate/pull/3" }],
        },
        claude,
      );
      expect(finished).toMatchObject({
        completedAt,
        meta: { links: [{ url: "https://github.com/example/gate/pull/3", kind: "pr" }] },
      });
      expect(finished.waitingOn).not.toBe("me");
      expect(core.listItemComments(item.id).at(-1)?.body).toBe("Fixed");
    });
  });

  describe("enforcing ownership on updateItem and bulkUpdateItems (#61)", () => {
    it("refuses another chat from changing waitingOn, waitingNote, agentRef, completed, or closing status", () => {
      const statuses = core.listStatuses(spaceId);
      const doneStatus = statuses.find((s) => s.group === "done");
      const canceledStatus = statuses.find((s) => s.group === "canceled");
      if (!doneStatus || !canceledStatus) throw new Error("Expected done and canceled statuses");

      // Rows 1-3: Chat A works on an item
      const tomatoes = addItem("Water the tomatoes");
      start(tomatoes.id, claude);
      expect(() =>
        core.updateItem(tomatoes.id, { waitingOn: "agent", agentRef: "chat-b" }, otherClaude),
      ).toThrow(
        /Claude Code has been working on "Water the tomatoes".*Start work with takeover: true first only if that was you, or if the user wants you to take over\./,
      );
      expect(() =>
        core.updateItem(tomatoes.id, { waitingOn: "me", waitingNote: "Look at this" }, otherClaude),
      ).toThrow(/Claude Code has been working on "Water the tomatoes".*Start work with takeover/);
      expect(() =>
        core.updateItem(tomatoes.id, { completedAt: core.nowIso() }, otherClaude),
      ).toThrow(/Claude Code has been working on "Water the tomatoes".*Start work with takeover/);
      expect(() => core.updateItem(tomatoes.id, { statusId: doneStatus.id }, otherClaude)).toThrow(
        /Claude Code has been working on "Water the tomatoes"/,
      );
      expect(() =>
        core.updateItem(tomatoes.id, { statusId: canceledStatus.id }, otherClaude),
      ).toThrow(/Claude Code has been working on "Water the tomatoes"/);
      expect(() =>
        core.updateItem(tomatoes.id, { archivedAt: core.nowIso() }, otherClaude),
      ).toThrow(/Claude Code has been working on "Water the tomatoes"/);

      // Row 4: Chat A handed in an item (waits for user check)
      const lawn = addItem("Mow the lawn");
      start(lawn.id, claude);
      core.finishAgentWork({ itemId: lawn.id, summary: "Mowed front and back" }, claude);
      expect(() => core.updateItem(lawn.id, { waitingOn: "agent" }, otherClaude)).toThrow(
        /"Mow the lawn" waits for the user to check work from Claude Code\. Start work with takeover: true first only if the user wants you to go on\./,
      );

      // Rows 5-6: Chat A asked a question with answers
      const hose = addItem("Buy a garden hose");
      start(hose.id, claude);
      core.askHuman(
        { itemId: hose.id, question: "20 or 30 metres?", answers: ["20m", "30m"] },
        claude,
      );
      expect(() => core.updateItem(hose.id, { waitingNote: "Never mind..." }, otherClaude)).toThrow(
        /"Buy a garden hose" waits for the user to answer a question from Claude Code\. Start work with takeover: true first only if the user answered it or wants you to go on\./,
      );
      expect(() => core.updateItem(hose.id, { waitingOn: null }, otherClaude)).toThrow(
        /"Buy a garden hose" waits for the user to answer a question from Claude Code\./,
      );

      // Bulk update rolls back atomically when any target item is owned by another chat
      const freeItem = addItem("Weed the path");
      expect(() =>
        core.bulkUpdateItems(
          { ids: [freeItem.id, tomatoes.id], patch: { completedAt: core.nowIso() } },
          otherClaude,
        ),
      ).toThrow(/Claude Code has been working on "Water the tomatoes"/);
      expect(core.getItem(freeItem.id)?.completedAt).toBeNull();
      expect(core.getItem(tomatoes.id)?.completedAt).toBeNull();

      // Same chat, non-ownership edits, comments, free items, humans, and humanApproved all stay allowed
      expect(core.updateItem(tomatoes.id, { priority: "high" }, otherClaude).priority).toBe("high");
      expect(
        core.createItemComment(
          { itemId: tomatoes.id, body: "Side note", kind: "note" },
          otherClaude,
        ).body,
      ).toBe("Side note");
      expect(
        core.updateItem(tomatoes.id, { waitingNote: "Halfway done" }, claude).waitingNote,
      ).toBe("Halfway done");
      expect(
        core.updateItem(
          tomatoes.id,
          { waitingOn: "agent", agentRef: "codex" },
          { ...codex, humanApproved: true },
        ).agentRef,
      ).toBe("codex");
      expect(core.updateItem(hose.id, { waitingOn: null }).waitingOn).toBeNull();
      expect(
        core.updateItem(freeItem.id, { completedAt: core.nowIso() }, otherClaude).completedAt,
      ).not.toBeNull();
    });

    it("rejects replyToItem on closed items for agent handback or questionId, and lets Q1 then Q2 both be answered by questionId", () => {
      updateT3Settings(core, {
        enabled: true,
        model: { provider: "codex", model: "gpt-5", options: [] },
      });
      const t3Chat: MutationOptions = {
        actor: { type: "agent", id: "claude-code" },
        threadId: "t3:chat-seq",
      };
      const canceledStatus = core.listStatuses(spaceId).find((s) => s.group === "canceled");
      if (!canceledStatus) throw new Error("Expected canceled status");

      // 1. Closed items (done, canceled, archived) refuse replyToItem when handing back to agent or using questionId
      const doneItem = addItem("Finished job");
      start(doneItem.id, t3Chat);
      core.askHuman({ itemId: doneItem.id, question: "First?" }, t3Chat);
      const doneTwo = core.askHuman({ itemId: doneItem.id, question: "Second?" }, t3Chat);
      const doneQ1Id = readOpenQuestions(doneTwo)[0]?.id;
      core.updateItem(doneItem.id, { completedAt: core.nowIso() });
      expect(() =>
        core.replyToItem({ itemId: doneItem.id, body: "Go on", handback: "agent" }),
      ).toThrow(/done, canceled or archived/);
      expect(() =>
        core.replyToItem({
          itemId: doneItem.id,
          body: "Yes",
          questionId: doneQ1Id,
          handback: "clear",
        }),
      ).toThrow(/done, canceled or archived/);
      expect(listWaitingReplies(core)).toEqual([]);

      const canceledItem = addItem("Canceled job");
      start(canceledItem.id, t3Chat);
      core.updateItem(canceledItem.id, { statusId: canceledStatus.id });
      expect(() =>
        core.replyToItem({ itemId: canceledItem.id, body: "Go on", handback: "agent" }),
      ).toThrow(/done, canceled or archived/);

      const archivedItem = addItem("Archived job");
      start(archivedItem.id, t3Chat);
      core.updateItem(archivedItem.id, { archivedAt: core.nowIso() });
      expect(() =>
        core.replyToItem({ itemId: archivedItem.id, body: "Go on", handback: "agent" }),
      ).toThrow(/done, canceled or archived/);

      // 2. Answering Q1 then Q2 both by questionId succeeds without 409 CONFLICT and still rejects stale Q1 ID
      const item = addItem("Paint the trim");
      start(item.id, t3Chat);
      core.askHuman(
        { itemId: item.id, question: "Gloss or matte?", answers: ["Gloss", "Matte"] },
        t3Chat,
      );
      const withTwo = core.askHuman(
        { itemId: item.id, question: "Two coats?", answers: ["Yes", "No"] },
        t3Chat,
      );
      const [q1, q2] = readOpenQuestions(withTwo);
      if (!q1 || !q2) throw new Error("Expected two open questions");

      const ans1 = core.replyToItem({
        itemId: item.id,
        body: "Matte",
        questionId: q1.id,
        handback: "agent",
      });
      expect(ans1.remainingQuestions).toBe(1);
      expect(ans1.item.waitingOn).toBe("me");
      expect(ans1.item.waitingNote).toBe("Two coats?");
      // Single-question UI helpers stay compatible
      expect(readOpenQuestions(ans1.item)).toEqual([]);
      expect(readSuggestedAnswers(ans1.item)).toEqual([
        { text: "Yes", isRecommended: false },
        { text: "No", isRecommended: false },
      ]);
      // Re-answering already-answered Q1 still fails with CONFLICT
      expect(() =>
        core.replyToItem({
          itemId: item.id,
          body: "Gloss",
          questionId: q1.id,
          handback: "agent",
        }),
      ).toThrow(/no longer open/);

      // Answering final question Q2 by its questionId succeeds cleanly, clears openQuestions, and bundles both for T3!
      const ans2 = core.replyToItem({
        itemId: item.id,
        body: "Yes",
        questionId: q2.id,
        handback: "agent",
      });
      expect(ans2.remainingQuestions).toBeUndefined();
      expect(ans2.item.waitingOn).toBe("agent");
      expect(ans2.item.meta.openQuestions).toBeUndefined();
      expect(ans2.comment.body).toBe("> Two coats?\n\nYes");
      const sent = takeReply(core);
      expect(sent?.body).toBe("> Gloss or matte?\n\nMatte\n\n> Two coats?\n\nYes");
    });

    it("treats approved and handoff comments as superseding earlier agent questions in getOpenQuestion", () => {
      // 1. Approved completion supersedes prior agent question -> reopen does not falsely lock or corrupt openQuestions
      const approvedItem = addItem("Order lumber");
      start(approvedItem.id, claude);
      core.askHuman({ itemId: approvedItem.id, question: "Pine or cedar?" }, claude);
      core.replyToItem({
        itemId: approvedItem.id,
        body: "Cedar approved",
        kind: "approved",
        handback: "complete",
      });
      // Reopen and set a human Needs me note
      core.updateItem(approvedItem.id, {
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Double-check delivery date",
      });
      // Another agent can start work without hitting a stale question ownership lock
      expect(start(approvedItem.id, codex).waitingOn).toBe("agent");

      // And asking a fresh question after reopen + approved does NOT absorb the human waitingNote into openQuestions
      const approvedItem2 = addItem("Order nails");
      start(approvedItem2.id, claude);
      core.askHuman({ itemId: approvedItem2.id, question: "Galvanized?" }, claude);
      core.replyToItem({
        itemId: approvedItem2.id,
        body: "Approved",
        kind: "approved",
        handback: "complete",
      });
      core.updateItem(approvedItem2.id, {
        completedAt: null,
        waitingOn: "me",
        waitingNote: "Human reminder",
      });
      const askedAfterApprove = core.askHuman(
        { itemId: approvedItem2.id, question: "How many boxes?" },
        codex,
      );
      expect(askedAfterApprove.waitingNote).toBe("How many boxes?");
      expect(readOpenQuestions(askedAfterApprove)).toEqual([]);

      // 2. Handoff supersedes prior agent question -> human later setting waitingOn="me" does not trigger stale lock
      const handedOffItem = addItem("Build bench");
      start(handedOffItem.id, claude);
      core.askHuman({ itemId: handedOffItem.id, question: "How wide?" }, claude);
      core.handoffItemToAgent({ itemId: handedOffItem.id, instructions: "Make it 180cm wide" });
      core.updateItem(handedOffItem.id, {
        waitingOn: "me",
        waitingNote: "Check varnish stock",
      });
      expect(start(handedOffItem.id, codex).waitingOn).toBe("agent");
    });
  });
});
