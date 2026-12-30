import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Alert, SlimEventNotification } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("opt-in morning summary notification", () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

  it("stays off by default, refuses agent edits, and validates start time", () => {
    const core = new B4WorkCore(":memory:");
    try {
      expect(core.getReminderSettings()).toEqual({
        morningReminderEnabled: false,
        morningReminderTime: "09:00",
        calendarFeedReminders: false,
        timedItemReminderEnabled: false,
      });

      core.createItem({ title: "Pay the rent", dueAt: "2026-12-27T23:59:59.000Z" });
      expect(core.checkMorningReminder(local(27, 9, 0))).toBeNull();

      expect(() =>
        core.updateReminderSettings({ morningReminderEnabled: true }, CLAUDE),
      ).toThrowError(/Only a human user/);
      expect(() => core.updateReminderSettings({ morningReminderTime: "25:00" })).toThrowError(
        /24-hour time/,
      );
      expect(() => core.updateReminderSettings({ morningReminderTime: "9am" })).toThrowError(
        /24-hour time/,
      );
    } finally {
      core.close();
    }
  });

  it("fires once per local day at or after the configured start time and persists across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-morning-reminder-"));
    const dbPath = join(dir, "state.sqlite");
    const core1 = new B4WorkCore(dbPath);
    try {
      core1.updateReminderSettings({ morningReminderEnabled: true, morningReminderTime: "08:30" });
      core1.createItem({ title: "Pay the rent", dueAt: "2026-12-27T23:59:59.000Z" });
      core1.createItem({ title: "Send invoice", dueAt: "2026-12-25T23:59:59.000Z" });
      core1.createItem({ title: "Call plumber", scheduledFor: "2026-12-26" });

      const emitted: Alert[] = [];
      const stopListening = core1.onAlert((alert) => emitted.push(alert));

      // Before configured start time: quiet
      expect(core1.checkMorningReminder(local(27, 8, 29))).toBeNull();
      expect(emitted).toEqual([]);

      // At start time: emits ONE concise alert opening Today
      const first = core1.checkMorningReminder(local(27, 8, 30));
      expect(first).toEqual({
        id: "morning-reminder:2026-12-27",
        topic: "morning-reminder",
        title: "Due today",
        text: "Pay the rent, and 2 more",
        itemId: null,
        spaceId: null,
        route: "/today",
      });
      expect(emitted).toEqual([first]);

      // Does not repeat later the same day
      expect(core1.checkMorningReminder(local(27, 10, 0))).toBeNull();
      stopListening();
    } finally {
      core1.close();
    }

    // Reopen the database to simulate a daemon restart: still does not repeat the same day
    const core2 = new B4WorkCore(dbPath);
    try {
      expect(core2.checkMorningReminder(local(27, 11, 0))).toBeNull();
      // Next local day: quiet before 08:30, then fires once at 08:30
      expect(core2.checkMorningReminder(local(28, 8, 29))).toBeNull();
      expect(core2.checkMorningReminder(local(28, 8, 30))).toMatchObject({
        id: "morning-reminder:2026-12-28",
        topic: "morning-reminder",
        title: "Overdue",
        text: "Send invoice, and 2 more",
        route: "/today",
      });
    } finally {
      core2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prioritizes due today over overdue over left from earlier, deduplicates, and skips when nothing qualifies", () => {
    const core = new B4WorkCore(":memory:", { clock: () => local(27, 9, 0) });
    try {
      core.updateReminderSettings({ morningReminderEnabled: true, morningReminderTime: "09:00" });

      // Nothing qualifying: plain scheduled for today, due tomorrow, completed, archived, or put off
      const todayOnly = core.createItem({ title: "Read book", scheduledFor: "2026-12-27" });
      const futureDue = core.createItem({
        title: "Tomorrow deadline",
        dueAt: "2026-12-28T23:59:59.000Z",
      });
      const doneItem = core.createItem({ title: "Done item", dueAt: "2026-12-27T23:59:59.000Z" });
      core.updateItem(doneItem.id, { completedAt: local(27, 8, 0).toISOString() });
      const putOffItem = core.createItem({
        title: "Put off bill",
        dueAt: "2026-12-27T23:59:59.000Z",
      });
      core.updateItem(putOffItem.id, { scheduledFor: "2026-12-30" });
      expect(core.checkMorningReminder(local(27, 9, 0))).toBeNull();

      // Only leftover item -> "Left from earlier"
      const leftover = core.createItem({ title: "Call plumber", scheduledFor: "2026-12-26" });
      expect(core.checkMorningReminder(local(27, 9, 0))).toMatchObject({
        title: "Left from earlier",
        text: "Call plumber",
        route: "/today",
      });

      // Next day: finish earlier items and add one that is BOTH overdue AND scheduled earlier -> deduplicated!
      core.updateItem(todayOnly.id, { completedAt: local(27, 12, 0).toISOString() });
      core.updateItem(futureDue.id, { completedAt: local(27, 12, 0).toISOString() });
      core.updateItem(leftover.id, { completedAt: local(27, 12, 0).toISOString() });
      core.createItem({
        title: "Pay the rent",
        scheduledFor: "2026-12-26",
        dueAt: "2026-12-26T23:59:59.000Z",
      });
      expect(core.checkMorningReminder(local(28, 9, 0))).toMatchObject({
        title: "Overdue",
        text: "Pay the rent",
        route: "/today",
      });

      // Next day: Today module disabled -> skips cleanly
      core.setModuleConfig("today", { globalMode: "disabled" });
      expect(core.checkMorningReminder(local(29, 9, 0))).toBeNull();
    } finally {
      core.close();
    }
  });
});

describe("opt-in ten-minute-before notification for timed items (#122)", () => {
  const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

  it("stays off by default, fires ten minutes before start, deduplicates across restarts, and re-arms when rescheduled", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-timed-reminder-"));
    const dbPath = join(dir, "state.sqlite");
    const core1 = new B4WorkCore(dbPath);
    try {
      const dentist = core1.createItem({
        title: "Dentist",
        scheduledFor: "2026-12-27T14:30",
      });
      const calendarEvent = core1.createItem({
        title: "14:35 Standup",
        scheduledFor: "2026-12-27",
        meta: { connector: "ics", startTime: "14:35" },
      });
      const doneItem = core1.createItem({
        title: "Done call",
        scheduledFor: "2026-12-27T14:30",
      });
      core1.updateItem(doneItem.id, { completedAt: local(27, 10, 0).toISOString() });

      // Off by default
      expect(core1.checkTimedItemReminders(local(27, 14, 20))).toEqual([]);

      core1.updateReminderSettings({ timedItemReminderEnabled: true });
      const emitted: Alert[] = [];
      const stopListening = core1.onAlert((alert) => emitted.push(alert));

      // Too early (11 minutes before): quiet
      expect(core1.checkTimedItemReminders(local(27, 14, 19))).toEqual([]);
      expect(emitted).toEqual([]);

      // 10 minutes before Dentist (14:20): fires Dentist only
      const first = core1.checkTimedItemReminders(local(27, 14, 20));
      expect(first).toEqual([
        {
          id: `timed-item:${dentist.id}:2026-12-27T14:30`,
          topic: `item:${dentist.id}`,
          title: "At 14:30",
          text: "Dentist",
          itemId: dentist.id,
          spaceId: dentist.spaceId,
        },
      ]);
      expect(emitted).toHaveLength(1);

      // 14:25: Dentist doesn't fire again; 14:35 Standup fires with leading duplicate time stripped
      const second = core1.checkTimedItemReminders(local(27, 14, 25));
      expect(second).toEqual([
        {
          id: `timed-item:${calendarEvent.id}:2026-12-27T14:35`,
          topic: `item:${calendarEvent.id}`,
          title: "At 14:35",
          text: "Standup",
          itemId: calendarEvent.id,
          spaceId: calendarEvent.spaceId,
        },
      ]);

      stopListening();
      core1.close();

      // Restart: already-sent items stay silent; rescheduling Dentist to 16:00 re-arms it
      const core2 = new B4WorkCore(dbPath);
      try {
        expect(core2.checkTimedItemReminders(local(27, 14, 28))).toEqual([]);
        core2.updateItem(dentist.id, { startTime: "16:00" });
        expect(core2.checkTimedItemReminders(local(27, 15, 49))).toEqual([]);
        expect(core2.checkTimedItemReminders(local(27, 15, 50))).toMatchObject([
          {
            id: `timed-item:${dentist.id}:2026-12-27T16:00`,
            title: "At 16:00",
            text: "Dentist",
            itemId: dentist.id,
          },
        ]);
        // Past start time never fires retroactively
        core2.createItem({ title: "Past call", scheduledFor: "2026-12-27T13:00" });
        expect(core2.checkTimedItemReminders(local(27, 16, 5))).toEqual([]);
        // Items in archived Spaces stay silent (#59)
        const archivedSp = core2.createSpace({ name: "Old Project", template: "project" });
        core2.createItem({
          spaceId: archivedSp.space.id,
          title: "Archived Space Meeting",
          scheduledFor: "2026-12-27T17:00",
        });
        core2.updateSpace(archivedSp.space.id, { archivedAt: "2026-12-27T12:00:00.000Z" });
        expect(core2.checkTimedItemReminders(local(27, 16, 55))).toEqual([]);
        // Midnight crossing: 00:05 tomorrow checked at 23:55 today fires cleanly
        const midnight = core2.createItem({
          title: "Flight check-in",
          scheduledFor: "2026-12-28T00:05",
        });
        expect(core2.checkTimedItemReminders(local(27, 23, 55))).toMatchObject([
          {
            id: `timed-item:${midnight.id}:2026-12-28T00:05`,
            title: "At 00:05",
            text: "Flight check-in",
            itemId: midnight.id,
          },
        ]);
      } finally {
        core2.close();
      }
    } finally {
      try {
        core1.close();
      } catch {
        // already closed above
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not persist morning or timed reminder markers when all alert listeners fail or reject", async () => {
    const core = new B4WorkCore(":memory:");
    try {
      core.updateReminderSettings({
        morningReminderEnabled: true,
        morningReminderTime: "09:00",
        timedItemReminderEnabled: true,
      });
      core.createItem({ title: "Pay the rent", dueAt: "2026-12-27T23:59:59.000Z" });
      core.createItem({ title: "Dentist", scheduledFor: "2026-12-27T09:15" });
      const atNineOhFive = local(27, 9, 5);

      // Sync listener returning false or throwing must not burn reminders
      const stopFalse = core.onAlert(() => false);
      expect(core.checkMorningReminder(atNineOhFive)).toBeNull();
      expect(core.checkTimedItemReminders(atNineOhFive)).toEqual([]);
      stopFalse();

      // Async listeners returning false or rejecting must not burn reminders
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const stopAsyncFalse = core.onAlert(async () => false);
      const stopAsyncReject = core.onAlert(async () => {
        throw new Error("socket closed");
      });
      try {
        expect(await core.deliverMorningReminder(atNineOhFive)).toBeNull();
        expect(await core.deliverTimedItemReminders(atNineOhFive)).toEqual([]);
      } finally {
        errSpy.mockRestore();
      }
      stopAsyncFalse();
      stopAsyncReject();

      // Subsequent healthy async listener receives both and persists the markers
      const received: Alert[] = [];
      const stopHealthy = core.onAlert(async (alert) => {
        received.push(alert);
        return true;
      });
      const morning = await core.deliverMorningReminder(atNineOhFive);
      const timed = await core.deliverTimedItemReminders(atNineOhFive);
      expect(morning).toMatchObject({ title: "Due today", text: "Pay the rent" });
      expect(timed).toMatchObject([{ title: "At 09:15", text: "Dentist" }]);
      expect(received).toHaveLength(2);

      // Markers are now persisted so subsequent deliveries do not repeat
      expect(await core.deliverMorningReminder(atNineOhFive)).toBeNull();
      expect(await core.deliverTimedItemReminders(atNineOhFive)).toEqual([]);
      stopHealthy();
    } finally {
      core.close();
    }
  });
});
