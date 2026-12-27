import { type Actor, readHandedIn, readSuggestedAnswers } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import type { MutationOptions } from "../context.ts";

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

      expect(core.askHuman({ title: "Paint", question: "Which color?" }, claude)).toMatchObject({
        title: "Paint",
        spaceId: null,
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
});
