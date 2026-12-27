import type { Alert, SlimEventNotification } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { syncGithubToCore } from "../connectors.ts";
import { type ApprovedEmail, addEmail, reportEmailProblem } from "../email.ts";
import { recordT3Start, resumeInChat, returnFromChat } from "../t3.ts";

const CLAUDE = { actor: { type: "agent", id: "claude-code" }, threadId: "chat-1" } as const;

describe("what the user hears about right away", () => {
  let core: B4WorkCore;
  let itemId: string;
  let events: SlimEventNotification[];

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    core.completeOnboarding({ presetId: "builder_pm" });
    const { space } = core.createSpace({ name: "Garden" });
    itemId = core.createItem({ spaceId: space.id, title: "Fix the gate" }).id;
    events = [];
    core.onEvent((event) => events.push(event));
  });

  afterEach(() => core.close());

  /** For everything since the last time. */
  function hear(): Alert[] {
    return events.splice(0).flatMap((event) => core.describeAlert(event) ?? []);
  }

  /** Asks to add an item. */
  function request(title: string) {
    return core.submitProposal(
      { kind: "command", commandId: "items.create", title: `Add "${title}"`, payload: { title } },
      (_proposal, options) => core.createItem({ title }, options),
      CLAUDE,
    );
  }

  it("an agent's question, with the item that it is about", () => {
    core.askHuman({ itemId, question: "Blue or green?", details: "Both are in stock." }, CLAUDE);
    expect(hear()).toMatchObject([
      {
        topic: `item:${itemId}`,
        title: 'Claude Code asks about "Fix the gate"',
        text: "Blue or green?",
        itemId,
      },
    ]);

    const { id } = core.askHuman({ question: "May I prune the roses now?" }, CLAUDE);
    expect(hear()).toMatchObject([
      { title: "Claude Code has a question", text: "May I prune the roses now?", itemId: id },
    ]);
  });

  it("work that an agent hands in, but not when there is nothing to check", () => {
    core.startAgentWork({ itemId }, CLAUDE);
    core.finishAgentWork({ itemId, summary: "The gate closes again." }, CLAUDE);
    expect(hear()).toMatchObject([
      { title: 'Claude Code finished "Fix the gate"', text: "The gate closes again.", itemId },
    ]);

    const { id } = core.createItem({ title: "Sweep the path" });
    core.finishAgentWork({ itemId: id, summary: "Swept.", needsReview: false }, CLAUDE);
    expect(hear()).toEqual([]);
  });

  it("an item that an agent gives to the user in another way", () => {
    core.updateItem(itemId, { waitingOn: "me" }, CLAUDE);
    expect(hear()).toMatchObject([{ title: "Claude Code needs you", text: "Fix the gate" }]);
    core.updateItem(itemId, { waitingNote: "Please buy a new hinge" }, CLAUDE);
    expect(hear()).toMatchObject([
      { title: 'Claude Code asks about "Fix the gate"', text: "Please buy a new hinge" },
    ]);
  });

  it("a request for approval, unless the user allows it without being asked", () => {
    const { proposal } = request("Buy a hinge");
    expect(hear()).toMatchObject([
      {
        topic: `proposal:${proposal.id}`,
        title: "Claude Code asks for your approval",
        text: 'Add "Buy a hinge"',
        itemId: null,
      },
    ]);

    core.createStandingOrder({
      name: "Agents may add items",
      commandId: "items.create",
      enabled: true,
      maxPerHour: 5,
    });
    expect(request("Buy a brush").autoApproved).toBe(true);
    expect(hear()).toEqual([]);
  });

  it("email that stopped working", () => {
    reportEmailProblem(core, "The mail server refused the password.");
    expect(hear()).toMatchObject([
      { title: "Email needs your attention", text: "The mail server refused the password." },
    ]);
  });

  it("follow-up emails on existing items and new emails landing directly in a Space", () => {
    const { space } = core.createSpace({ name: "Home" });
    let count = 0;
    const makeEmail = (more: Partial<ApprovedEmail> = {}): ApprovedEmail => {
      count += 1;
      return {
        messageKey: `msg-${count}`,
        threadKey: "thread-1",
        messageId: `<msg-${count}@example.com>`,
        from: "Alex Doe <alex@example.com>",
        subject: "Leaking sink",
        receivedAt: "2026-12-22T10:00:00.000Z",
        text: "Can you take a look this week?",
        replyText: more.text ?? "Can you take a look this week?",
        attachments: [],
        url: null,
        ...more,
      };
    };

    // New thread in Intake has its own sidebar badge and does not alert
    const intake = addEmail(core, makeEmail({ threadKey: "intake-thread" }), { spaceId: null });
    expect(hear()).toEqual([]);

    // Follow-up email on an existing non-agent item notifies with the first line and user note
    core.updateItem(intake.item?.id ?? "", { waitingOn: "other", waitingNote: "Sam's price" });
    hear();
    addEmail(
      core,
      makeEmail({
        threadKey: "intake-thread",
        text: "Sam says 400. Can you say yes by tonight?",
      }),
      { spaceId: null },
    );
    expect(hear()).toMatchObject([
      {
        topic: `item:${intake.item?.id}`,
        title: "Leaking sink",
        text: "New email: Sam says 400. Can you say yes by tonight? Your note was: Sam's price",
        itemId: intake.item?.id,
      },
    ]);

    // Follow-up reopening a completed item notifies with the reopened note
    core.updateItem(intake.item?.id ?? "", { completedAt: "2026-12-22T11:00:00.000Z" });
    hear();
    addEmail(
      core,
      makeEmail({ threadKey: "intake-thread", text: "The quote was for the wrong wall." }),
      { spaceId: null },
    );
    expect(hear()).toMatchObject([
      {
        topic: `item:${intake.item?.id}`,
        title: "Leaking sink",
        text: "Reopened by email: The quote was for the wrong wall.",
        itemId: intake.item?.id,
      },
    ]);

    // Follow-up on an item currently with an agent stays quiet
    core.updateItem(intake.item?.id ?? "", { waitingOn: "agent", waitingNote: "Working on it" });
    hear();
    addEmail(core, makeEmail({ threadKey: "intake-thread", text: "Also check the pipe." }), {
      spaceId: null,
    });
    expect(hear()).toEqual([]);

    // New thread placed directly into a Space notifies immediately when no email agent runs
    const inSpace = addEmail(
      core,
      makeEmail({ threadKey: "space-thread", subject: "Call plumber", text: "It leaks now." }),
      { spaceId: space.id },
    );
    expect(hear()).toMatchObject([
      {
        topic: `item:${inSpace.item?.id}`,
        title: "Call plumber",
        text: "New email: It leaks now.",
        itemId: inSpace.item?.id,
        spaceId: space.id,
      },
    ]);

    // New thread in a Space that an email agent will immediately pick up stays quiet
    addEmail(
      core,
      makeEmail({ threadKey: "agent-space-thread", subject: "Handled by agent", text: "Book it." }),
      { spaceId: space.id, agentSince: "2026-12-22T09:00:00.000Z" },
    );
    expect(hear()).toEqual([]);
  });

  it("an agent in T3 Code that has stopped, but not that it goes on", () => {
    const project = { id: "garden", title: "Garden" };
    recordT3Start(core, { itemId, chatId: "chat-1", project });
    returnFromChat(core, itemId, "The agent stopped without a word.", "chat-1");
    expect(hear()).toMatchObject([
      { title: "Fix the gate", text: "The agent stopped without a word.", itemId },
    ]);
    resumeInChat(core, itemId);
    expect(hear()).toEqual([]);
  });

  it("nothing that can wait", async () => {
    core.updateItem(itemId, { waitingOn: "me", waitingNote: "Think about it" });
    core.updateItem(itemId, { waitingOn: null });
    core.startAgentWork({ itemId, note: "I will look at the hinge" }, CLAUDE);
    core.createItemComment({ itemId, body: "It is the hinge.", kind: "note" }, CLAUDE);
    core.createItem({ title: "Buy a hinge" }, CLAUDE);
    core.addSample();
    // GitHub tells people itself, and the first sync can bring many at once
    const pullRequest = {
      number: 7,
      title: "Paint it",
      url: "https://github.com/alex/garden/pull/7",
      repository: { nameWithOwner: "alex/garden" },
    };
    await syncGithubToCore(core, {
      runner: async (args) => JSON.stringify(args.includes("prs") ? [pullRequest] : []),
    });
    expect(core.listItems({ waitingOn: "me" }).length).toBeGreaterThan(0);
    expect(hear()).toEqual([]);
  });

  it("nothing that has been taken care of since", () => {
    core.askHuman({ itemId, question: "Blue or green?" }, CLAUDE);
    core.replyToItem({ itemId, body: "Blue", handback: "agent" });
    expect(hear()).toEqual([]);

    core.rejectProposal(request("Buy a hinge").proposal.id);
    expect(hear()).toEqual([]);
  });

  it("nothing when an agent takes back a change of its own", () => {
    core.updateItem(itemId, { waitingOn: "me", waitingNote: "Think about it" });
    core.updateItem(itemId, { waitingOn: "agent" }, { ...CLAUDE, batchId: "batch-1" });
    core.undoBatch("batch-1", CLAUDE);
    expect(core.getItem(itemId)?.waitingOn).toBe("me");
    expect(hear()).toEqual([]);
  });
});
