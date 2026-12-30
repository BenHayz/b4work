import type { Item, RepeatRule } from "@b4work/contracts";
import { formatHumanDateKey, readItemLinks } from "@b4work/contracts";
import { comingDates, nextOccurrenceForItem } from "@b4work/contracts/recurrence";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { CommandRegistry } from "../commands.ts";
import { B4WorkError } from "../errors.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";
import { createItemUpdateEffects } from "../items.ts";

const START = "2026-12-22";
const END = "2027-07-31";

describe("Items that repeat", () => {
  let core: B4WorkCore;
  let today: string;

  beforeEach(() => {
    today = START;
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${today}T10:00:00`) });
  });

  afterEach(() => core.close());

  function completeOn(item: Item, day: string): Item {
    today = day;
    core.updateItem(item.id, { completedAt: new Date(`${day}T10:00:00`).toISOString() });
    const [next, ...others] = core
      .listItems({ repeating: true, includeCompleted: false })
      .filter((candidate) => candidate.title === item.title);
    expect(others).toEqual([]);
    if (!next) throw new Error(`Expected next occurrence for "${item.title}"`);
    return next;
  }

  /** The days it comes back on when someone does it each time on its day, or today if it is late. */
  function doItEachTime(first: Item): string[] {
    const days: string[] = [];
    for (let item = first; ; ) {
      if (item.scheduledFor && item.scheduledFor > today) today = item.scheduledFor;
      core.updateItem(item.id, { completedAt: new Date(`${today}T10:00:00`).toISOString() });
      const [next, ...others] = core.listItems({ repeating: true, includeCompleted: false });
      expect(others).toEqual([]);
      if (!next?.scheduledFor) throw new Error("It should come back");
      if (next.scheduledFor > END) return days;
      days.push(next.scheduledFor);
      item = next;
    }
  }

  const rules: Array<Omit<RepeatRule, "from">> = [
    { frequency: "daily", interval: 5 },
    { frequency: "weekdays", interval: 1 },
    { frequency: "weekdays", interval: 3 },
    { frequency: "weekly", interval: 1 },
    { frequency: "weekly", interval: 3 },
    { frequency: "monthly", interval: 1 },
    { frequency: "monthly", interval: 2 },
  ];

  it.each(rules)(
    "come back on the days that the calendar shows ($interval, $frequency)",
    (rule) => {
      for (const day of ["2026-11-14", "2026-12-20", START, "2026-12-24", "2026-12-31"]) {
        today = START;
        core.createItem({ title: "Something without an end", type: "task", scheduledFor: day });
        const item = core.createItem({
          title: "Water the plants",
          type: "task",
          scheduledFor: day,
          repeatRule: { ...rule, from: "scheduled" },
        });
        const expected = comingDates(item, { from: START, to: END, todayKey: START });
        expect(expected.length).toBeGreaterThan(2);
        expect(doItEachTime(item)).toEqual(expected);
        for (const { id } of core.listItems({ repeating: true })) core.deleteItem(id);
      }
    },
  );

  it("stays on the new day after a monthly item is moved from the 1st to the 15th", () => {
    today = "2027-01-01";
    const jan = core.createItem({
      title: "Pay the rent",
      type: "task",
      scheduledFor: "2027-01-01",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });

    const feb = completeOn(jan, "2027-01-01");
    expect(feb.scheduledFor).toBe("2027-02-01");
    expect(feb.meta.recurrenceAnchorDay).toBeUndefined();

    // Move February occurrence to the 15th -> Calendar and future months stay on the 15th
    const febMoved = core.updateItem(feb.id, { scheduledFor: "2027-02-15" });
    expect(
      comingDates(febMoved, { from: "2027-02-01", to: "2027-05-31", todayKey: "2027-02-01" }),
    ).toEqual(["2027-03-15", "2027-04-15", "2027-05-15"]);

    const mar = completeOn(febMoved, "2027-02-15");
    expect(mar.scheduledFor).toBe("2027-03-15");
    expect(mar.meta.recurrenceAnchorDay).toBeUndefined();

    const apr = completeOn(mar, "2027-03-15");
    expect(apr.scheduledFor).toBe("2027-04-15");

    // Removing and re-adding Repeat on a new day also uses the current planned day
    core.updateItem(apr.id, { repeatRule: null });
    core.updateItem(apr.id, { scheduledFor: "2027-04-20" });
    const aprRestored = core.updateItem(apr.id, {
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    const may = completeOn(aprRestored, "2027-04-20");
    expect(may.scheduledFor).toBe("2027-05-20");
  });

  it("counts monthly items with from='completion' purely from the completion date", () => {
    today = "2027-01-10";
    const jan = core.createItem({
      title: "Change the water filter",
      type: "task",
      scheduledFor: "2027-01-10",
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
    });

    const feb = completeOn(jan, "2027-01-10");
    expect(feb.scheduledFor).toBe("2027-02-10");
    expect(feb.meta.recurrenceAnchorDay).toBeUndefined();

    const mar = completeOn(feb, "2027-02-27");
    expect(mar.scheduledFor).toBe("2027-03-27");
    expect(mar.meta.recurrenceAnchorDay).toBeUndefined();

    const apr = completeOn(mar, "2027-03-29");
    expect(apr.scheduledFor).toBe("2027-04-29");
    expect(apr.meta.recurrenceAnchorDay).toBeUndefined();

    // First done on the 1st, next done on Feb 28 -> comes back on Mar 28 (never Mar 1)
    today = "2027-01-01";
    const firstOn1st = core.createItem({
      title: "Clean coffee grinder",
      type: "task",
      scheduledFor: "2027-01-01",
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
    });
    const second = completeOn(firstOn1st, "2027-01-01");
    expect(second.scheduledFor).toBe("2027-02-01");
    const third = completeOn(second, "2027-02-28");
    expect(third.scheduledFor).toBe("2027-03-28");
    expect(third.meta.recurrenceAnchorDay).toBeUndefined();

    // First done on Jan 31 -> Feb 28 -> done on Feb 28 -> Mar 28 (no remembered anchor day)
    today = "2027-01-31";
    const endOfMonth = core.createItem({
      title: "Check tire pressure",
      type: "task",
      scheduledFor: "2027-01-31",
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
    });
    const nextFeb = completeOn(endOfMonth, "2027-01-31");
    expect(nextFeb.scheduledFor).toBe("2027-02-28");
    expect(nextFeb.meta.recurrenceAnchorDay).toBeUndefined();
    const nextMar = completeOn(nextFeb, "2027-02-28");
    expect(nextMar.scheduledFor).toBe("2027-03-28");
  });

  it("uses the current planned day when a weekly item switches to monthly", () => {
    today = "2027-01-04";
    const w1 = core.createItem({
      title: "Call the bank",
      type: "task",
      scheduledFor: "2027-01-04",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    const w2 = completeOn(w1, "2027-01-04");
    expect(w2.scheduledFor).toBe("2027-01-11");
    expect(w2.meta.recurrenceAnchorDay).toBeUndefined();

    const w3 = completeOn(w2, "2027-01-11");
    expect(w3.scheduledFor).toBe("2027-01-18");
    expect(w3.meta.recurrenceAnchorDay).toBeUndefined();

    const w4 = completeOn(w3, "2027-01-18");
    expect(w4.scheduledFor).toBe("2027-01-25");
    expect(w4.meta.recurrenceAnchorDay).toBeUndefined();

    const asMonthly = core.updateItem(w4.id, {
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    const feb = completeOn(asMonthly, "2027-01-25");
    expect(feb.scheduledFor).toBe("2027-02-25");
    const mar = completeOn(feb, "2027-02-25");
    expect(mar.scheduledFor).toBe("2027-03-25");

    // Legacy weekly item that already carried a stale anchor day forgets it on switch to monthly
    const legacyWeekly = core.createItem({
      title: "Legacy weekly to monthly",
      type: "task",
      scheduledFor: "2027-02-28",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      meta: { recurrenceAnchorDay: 31 },
    });
    const switched = core.updateItem(legacyWeekly.id, {
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    expect(switched.meta.recurrenceAnchorDay).toBeUndefined();
    const afterSwitch = completeOn(switched, "2027-02-28");
    expect(afterSwitch.scheduledFor).toBe("2027-03-28");
  });

  it("preserves the 31st across short months for both completions and skips", () => {
    today = "2027-01-31";
    const jan = core.createItem({
      title: "Month-end reconciliation",
      type: "task",
      scheduledFor: "2027-01-31",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });

    const feb = completeOn(jan, "2027-01-31");
    expect(feb.scheduledFor).toBe("2027-02-28");
    expect(feb.meta.recurrenceAnchorDay).toBe(31);

    const mar = completeOn(feb, "2027-02-28");
    expect(mar.scheduledFor).toBe("2027-03-31");
    expect(mar.meta.recurrenceAnchorDay).toBeUndefined();

    const apr = completeOn(mar, "2027-03-31");
    expect(apr.scheduledFor).toBe("2027-04-30");
    expect(apr.meta.recurrenceAnchorDay).toBe(31);

    const may = completeOn(apr, "2027-04-30");
    expect(may.scheduledFor).toBe("2027-05-31");
    expect(may.meta.recurrenceAnchorDay).toBeUndefined();

    // Skipping month by month follows the exact same sequence and calendar dates
    today = "2027-01-31";
    const skippable = core.createItem({
      title: "Month-end archive",
      type: "task",
      scheduledFor: "2027-01-31",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    expect(
      comingDates(skippable, { from: "2027-01-31", to: "2027-05-31", todayKey: "2027-01-31" }),
    ).toEqual(["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]);

    const sFeb = core.skipRecurringOccurrence(skippable.id);
    expect(sFeb.scheduledFor).toBe("2027-02-28");
    expect(sFeb.meta.recurrenceAnchorDay).toBe(31);

    const sMar = core.skipRecurringOccurrence(skippable.id);
    expect(sMar.scheduledFor).toBe("2027-03-31");
    expect(sMar.meta.recurrenceAnchorDay).toBeUndefined();

    const sApr = core.skipRecurringOccurrence(skippable.id);
    expect(sApr.scheduledFor).toBe("2027-04-30");
    expect(sApr.meta.recurrenceAnchorDay).toBe(31);

    const sMay = core.skipRecurringOccurrence(skippable.id);
    expect(sMay.scheduledFor).toBe("2027-05-31");
    expect(sMay.meta.recurrenceAnchorDay).toBeUndefined();

    // Leap year: Jan 31 -> Feb 29 (anchor 31) -> Mar 31
    today = "2028-01-31";
    const leap = core.createItem({
      title: "Leap year month-end",
      type: "task",
      scheduledFor: "2028-01-31",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    const leapFeb = completeOn(leap, "2028-01-31");
    expect(leapFeb.scheduledFor).toBe("2028-02-29");
    expect(leapFeb.meta.recurrenceAnchorDay).toBe(31);
    const leapMar = completeOn(leapFeb, "2028-02-29");
    expect(leapMar.scheduledFor).toBe("2028-03-31");
    expect(leapMar.meta.recurrenceAnchorDay).toBeUndefined();
  });

  it("preserves recurrenceAnchorDay on interval/limit edits and clears it when anchor semantics or dates change via update, bulk update, or proposals", () => {
    today = "2027-01-31";
    const makeClampedFeb28 = (title: string): Item => {
      const jan = core.createItem({
        title,
        type: "task",
        scheduledFor: "2027-01-31",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });
      const feb = completeOn(jan, "2027-01-31");
      expect(feb.scheduledFor).toBe("2027-02-28");
      expect(feb.meta.recurrenceAnchorDay).toBe(31);
      return feb;
    };

    // 1. Changing interval keeps anchor day so the series stays anchored to the 31st
    const intervalItem = makeClampedFeb28("Change interval");
    const everyTwo = core.updateItem(intervalItem.id, {
      repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
    });
    expect(everyTwo.meta.recurrenceAnchorDay).toBe(31);
    const apr = completeOn(everyTwo, "2027-02-28");
    expect(apr.scheduledFor).toBe("2027-04-30");
    expect(apr.meta.recurrenceAnchorDay).toBe(31);
    const jun = completeOn(apr, "2027-04-30");
    expect(jun.scheduledFor).toBe("2027-06-30");
    expect(jun.meta.recurrenceAnchorDay).toBe(31);
    const aug = completeOn(jun, "2027-06-30");
    expect(aug.scheduledFor).toBe("2027-08-31");
    expect(aug.meta.recurrenceAnchorDay).toBeUndefined();

    // 2. Switching counted-from forgets anchor day (and Undo restores it)
    const fromItem = makeClampedFeb28("Change from");
    const toCompletion = core.updateItem(fromItem.id, {
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
    });
    expect(toCompletion.meta.recurrenceAnchorDay).toBeUndefined();
    core.undoLatestUserAction();
    expect(core.getItem(fromItem.id)?.meta.recurrenceAnchorDay).toBe(31);

    // 3. Bulk-updating scheduledFor to mid-month clears anchor day
    const bulkItem = makeClampedFeb28("Bulk reschedule");
    core.bulkUpdateItems({ ids: [bulkItem.id], patch: { scheduledFor: "2027-02-15" } });
    expect(core.getItem(bulkItem.id)?.meta.recurrenceAnchorDay).toBeUndefined();

    // 4. Approving an items.update proposal that changes anchor semantics clears anchor day
    const proposalItem = makeClampedFeb28("Proposal repeat change");
    const commands = new CommandRegistry(core);
    const proposal = core.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "Switch to last day of month",
      payload: {
        id: proposalItem.id,
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled", monthLastDay: true },
      },
    });
    core.approveProposal(proposal.id, (prop, execOpts) =>
      commands.execute(prop.commandId, prop.payload, execOpts),
    );
    expect(core.getItem(proposalItem.id)?.meta.recurrenceAnchorDay).toBeUndefined();
  });

  it("never stores recurrenceAnchorDay on daily, weekdays, or weekly items", () => {
    today = "2027-01-15";
    for (const frequency of ["daily", "weekdays", "weekly"] as const) {
      const item = core.createItem({
        title: `Repeat ${frequency}`,
        type: "task",
        scheduledFor: "2027-01-15",
        repeatRule: { frequency, interval: 1, from: "scheduled" },
      });
      const skipped = core.skipRecurringOccurrence(item.id);
      expect(skipped.meta.recurrenceAnchorDay).toBeUndefined();
      const next = completeOn(skipped, skipped.scheduledFor ?? "2027-01-16");
      expect(next.meta.recurrenceAnchorDay).toBeUndefined();
    }
  });

  it("self-heals existing items with stale recurrenceAnchorDay consistently across calendar, skip, proposal preview, and completion", () => {
    today = "2027-02-15";
    const staleMoved = core.createItem({
      title: "Stale moved monthly item",
      type: "task",
      scheduledFor: "2027-02-15",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      meta: { recurrenceAnchorDay: 1 },
    });

    // Calendar, shared UI helper, and proposal preview all agree on March 15
    expect(
      comingDates(staleMoved, { from: "2027-02-15", to: "2027-05-31", todayKey: "2027-02-15" }),
    ).toEqual(["2027-03-15", "2027-04-15", "2027-05-15"]);
    expect(
      nextOccurrenceForItem(
        { ...staleMoved, repeatRule: staleMoved.repeatRule as RepeatRule },
        "2027-02-15",
        "skip",
      ).dateKey,
    ).toBe("2027-03-15");

    const skipProposal = core.createProposal({
      kind: "command",
      commandId: "items.skip_occurrence",
      title: "Skip stale monthly item",
      payload: { id: staleMoved.id },
    });
    const diff = core.computeProposalDiffs([skipProposal])[skipProposal.id];
    expect(diff?.fields).toContainEqual(
      expect.objectContaining({ field: "scheduledFor", before: "2027-02-15", after: "2027-03-15" }),
    );

    // Skipping heals the item in-place and removes the stale anchor
    const skipped = core.skipRecurringOccurrence(staleMoved.id);
    expect(skipped.scheduledFor).toBe("2027-03-15");
    expect(skipped.meta.recurrenceAnchorDay).toBeUndefined();

    // Completing another stale item spawns March 15 without the stale anchor
    const staleComplete = core.createItem({
      title: "Stale monthly complete",
      type: "task",
      scheduledFor: "2027-02-15",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      meta: { recurrenceAnchorDay: 1 },
    });
    const spawned = completeOn(staleComplete, "2027-02-15");
    expect(spawned.scheduledFor).toBe("2027-03-15");
    expect(spawned.meta.recurrenceAnchorDay).toBeUndefined();

    // Pre-existing from='completion' item with stale anchor also self-heals on skip, preview, and completion
    today = "2027-02-27";
    const staleCompletion = core.createItem({
      title: "Stale completion monthly item",
      type: "task",
      scheduledFor: "2027-02-10",
      repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
      meta: { recurrenceAnchorDay: 10 },
    });
    expect(
      nextOccurrenceForItem(
        { ...staleCompletion, repeatRule: staleCompletion.repeatRule as RepeatRule },
        "2027-02-27",
        "skip",
      ).dateKey,
    ).toBe("2027-03-27");
    const skipCompProposal = core.createProposal({
      kind: "command",
      commandId: "items.skip_occurrence",
      title: "Skip stale completion monthly item",
      payload: { id: staleCompletion.id },
    });
    const compDiff = core.computeProposalDiffs([skipCompProposal])[skipCompProposal.id];
    expect(compDiff?.fields).toContainEqual(
      expect.objectContaining({ field: "scheduledFor", before: "2027-02-10", after: "2027-03-27" }),
    );
    const skippedComp = core.skipRecurringOccurrence(staleCompletion.id);
    expect(skippedComp.scheduledFor).toBe("2027-03-27");
    expect(skippedComp.meta.recurrenceAnchorDay).toBeUndefined();
  });

  it("issue #72: carries full nested subtask tree, done+archived subtasks, dependencies, daySlot, relative dates, cycle, unchecked boxes, clean round metadata, skip subtask shift, and Trash restore guard on one item", () => {
    today = "2026-12-26";
    const { space, statuses } = core.createSpace({ name: "Home", template: "project" });
    const doneStatus = statuses.find((s) => s.group === "done");
    const defaultOpen =
      statuses.find((s) => s.isDefault) ?? statuses.find((s) => s.group === "todo");
    if (!doneStatus || !defaultOpen) throw new Error("Expected statuses");

    const winter = core.createCycle({
      spaceId: space.id,
      name: "Winter",
      startDate: "2026-12-20",
      endDate: "2027-01-31",
    });

    const externalBlocker = core.createItem({
      spaceId: space.id,
      title: "External plumber visit",
    });

    // Build ONE repeating item combining every aspect of issue #72
    const parent = core.createItem({
      spaceId: space.id,
      cycleId: winter.id,
      title: "Weekly garden & house check",
      description: [
        "- [x] Download the statements",
        "- [X] Match the receipts",
        "  * [x] Check utilities",
        "1. [x] Send the summary",
        "```md",
        "- [x] Keep code fence example ticked",
        "```",
      ].join("\n"),
      scheduledFor: "2026-12-26",
      dueAt: "2026-12-27T23:59:59.000Z",
      daySlot: "morning",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      blockedByIds: [externalBlocker.id],
      meta: {
        templateId: "tpl_garden",
        templateName: "Garden Round",
        links: [
          {
            id: "dec-report",
            url: "https://example.com/reports/december",
            title: "December Report",
            kind: "doc",
          },
          {
            id: "agent-pr",
            url: "https://github.com/example/repo/pull/99",
            title: "PR #99",
            kind: "pr",
          },
        ],
        answers: { to: "agent-1", options: ["Yes", "No"] },
        waitingSince: "2026-12-25T09:00:00.000Z",
        putOffOn: "2026-12-25",
        leftAsItIsOn: "2026-12-25",
        t3ThreadId: "t3:old-round-thread",
        agentQuestion: "Should we order mulch?",
        askedAbout: { prUrls: ["https://github.com/example/repo/pull/99"] },
        _t3WaitingKind: "handoff",
      },
    });

    // Subtask 1: Greenhouse — done AND archived, with a nested sub-subtask (also with checked boxes) and a 3rd-level task
    const greenhouse = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Greenhouse",
      description: "- [x] Check thermostat\n- [X] Mist seedlings",
      scheduledFor: "2026-12-26",
      dueAt: "2026-12-26T23:59:59.000Z",
      daySlot: "morning",
    });
    const greenhousePump = core.createItem({
      spaceId: space.id,
      parentId: greenhouse.id,
      title: "Check drip pump",
      description: "- [x] Flush nozzle\n```txt\n- [x] Keep fence\n```",
      scheduledFor: "2026-12-25",
      dueAt: "2026-12-26T23:59:59.000Z",
      daySlot: "afternoon",
    });
    const pumpFilter = core.createItem({
      spaceId: space.id,
      parentId: greenhousePump.id,
      title: "Rinse filter screen",
      scheduledFor: "2026-12-25",
    });

    // Subtask 2: Balcony — waits for Greenhouse AND an external blocker, evening slot, scheduled & due
    const balcony = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Balcony",
      daySlot: "evening",
      scheduledFor: "2026-12-26",
      dueAt: "2026-12-27T23:59:59.000Z",
      blockedByIds: [greenhouse.id, externalBlocker.id],
    });

    // Subtask 3: Earlier sibling that waits for a LATER sibling (tests deferred pass-2 dependency remapping!)
    const wrapUp = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Lock shed",
      scheduledFor: "2026-12-26",
    });

    // Subtask 4: Archived WITHOUT being done (plus a child under it) — MUST stay away!
    const archivedOpen = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Repaint fence (archived open)",
      scheduledFor: "2026-12-26",
    });
    core.createItem({
      spaceId: space.id,
      parentId: archivedOpen.id,
      title: "Buy paint",
    });
    core.updateItem(archivedOpen.id, { archivedAt: core.nowIso() });

    // Subtask 5: Soft-deleted subtask — MUST stay away!
    const deletedSub = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Deleted chore",
    });
    core.deleteItem(deletedSub.id);

    // 28 more direct subtasks so total eligible direct subtasks > 25 (31 direct + 2 nested = 33 total!)
    const extraSubs: Item[] = [];
    for (let i = 1; i <= 28; i += 1) {
      extraSubs.push(
        core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: `Bed ${String(i).padStart(2, "0")}`,
        }),
      );
    }
    const lastExtra = extraSubs[extraSubs.length - 1] as Item;
    // Wire reverse-order dependency (Lock shed waits for Bed 28) AND parent-waits-for-child (Greenhouse waits for Check drip pump)
    core.updateItem(wrapUp.id, { blockedByIds: [lastExtra.id] });
    core.updateItem(greenhouse.id, { blockedByIds: [greenhousePump.id] });

    // Mark Greenhouse + its nested tasks DONE, then archive Greenhouse (done + archived MUST come along!)
    core.updateItem(pumpFilter.id, { statusId: doneStatus.id });
    core.updateItem(greenhousePump.id, { statusId: doneStatus.id });
    core.updateItem(greenhouse.id, { statusId: doneStatus.id });
    core.updateItem(greenhouse.id, { archivedAt: core.nowIso() });

    // First test Skip this time: parent shifts +7 days (2026-12-26 -> 2027-01-02) AND open dated subtasks shift +7 days!
    const skipped = core.skipRecurringOccurrence(parent.id);
    expect(skipped.scheduledFor).toBe("2027-01-02");
    expect(skipped.dueAt).toBe("2027-01-03T23:59:59.000Z");
    expect(core.getItem(balcony.id)?.scheduledFor).toBe("2027-01-02");
    expect(core.getItem(balcony.id)?.dueAt).toBe("2027-01-03T23:59:59.000Z");
    expect(core.getItem(wrapUp.id)?.scheduledFor).toBe("2027-01-02");
    // Archived or completed subtasks are untouched by skip
    expect(core.getItem(greenhouse.id)?.dueAt).toBe("2026-12-26T23:59:59.000Z");
    expect(core.getItem(archivedOpen.id)?.scheduledFor).toBe("2026-12-26");

    // 1-click Undo reverts BOTH the skipped parent AND all shifted subtasks back to Dec 26!
    core.undoLatestUserAction();
    expect(core.getItem(parent.id)?.scheduledFor).toBe("2026-12-26");
    expect(core.getItem(parent.id)?.dueAt).toBe("2026-12-27T23:59:59.000Z");
    expect(core.getItem(balcony.id)?.scheduledFor).toBe("2026-12-26");
    expect(core.getItem(balcony.id)?.dueAt).toBe("2026-12-27T23:59:59.000Z");
    expect(core.getItem(wrapUp.id)?.scheduledFor).toBe("2026-12-26");

    // Now COMPLETE the parent on 2026-12-26 -> spawns 2027-01-02 round!
    core.updateItem(parent.id, { statusId: doneStatus.id });
    const next = core
      .listItems({ spaceId: space.id, topLevelOnly: true, includeCompleted: false })
      .find((it) => it.title === "Weekly garden & house check");
    if (!next) throw new Error("Expected spawned next occurrence");

    // 1) Parent dates, cycle, unchecked checklist boxes, and clean round metadata
    expect(next.scheduledFor).toBe("2027-01-02");
    expect(next.dueAt).toBe("2027-01-03T23:59:59.000Z");
    expect(next.daySlot).toBe("morning");
    expect(next.cycleId).toBe(winter.id);
    expect(next.blockedByIds).toEqual([]);
    expect(next.description).toBe(
      [
        "- [ ] Download the statements",
        "- [ ] Match the receipts",
        "  * [ ] Check utilities",
        "1. [ ] Send the summary",
        "```md",
        "- [x] Keep code fence example ticked",
        "```",
      ].join("\n"),
    );
    // Round-only metadata stripped; static template + fresh series markers kept
    expect(next.meta).toEqual({
      templateId: "tpl_garden",
      templateName: "Garden Round",
      recurrenceSeriesId: parent.id,
      spawnedFromItemId: parent.id,
    });
    expect(readItemLinks(next.meta)).toEqual([]);
    // Completed round keeps its original links & ticked notes intact
    expect(readItemLinks(core.getItem(parent.id)?.meta)).toHaveLength(2);
    expect(core.getItem(parent.id)?.description).toContain("- [x] Download the statements");

    // Cycle counts include the new open round alongside the completed round!
    const winterProgress = core
      .listCyclesWithProgress(space.id)
      .find((c) => c.cycle.id === winter.id);
    expect(winterProgress?.totalItems).toBe(2);
    expect(winterProgress?.completedItems).toBe(1);

    // 2) ALL 31 direct subtasks (exceeding 25!), with archived-open & deleted excluded
    const directSubs = core.listSubtasks(next.id);
    expect(directSubs).toHaveLength(31);
    expect(directSubs.some((s) => s.title.includes("Repaint fence"))).toBe(false);
    expect(directSubs.some((s) => s.title === "Deleted chore")).toBe(false);
    expect(directSubs.every((s) => s.completedAt === null && s.archivedAt === null)).toBe(true);
    expect(directSubs.every((s) => s.statusId === defaultOpen.id)).toBe(true);

    // 3) Done+archived Greenhouse came along open with nested sub-subtasks, unchecked boxes, daySlot, and shifted dates!
    const nextGreenhouse = directSubs.find((s) => s.title === "Greenhouse");
    if (!nextGreenhouse) throw new Error("Expected Greenhouse subtask");
    expect(nextGreenhouse.dueAt).toBe("2027-01-02T23:59:59.000Z");
    expect(nextGreenhouse.daySlot).toBe("morning");
    expect(nextGreenhouse.description).toBe("- [ ] Check thermostat\n- [ ] Mist seedlings");

    const nextGreenhouseChildren = core.listSubtasks(nextGreenhouse.id);
    expect(nextGreenhouseChildren).toHaveLength(1);
    const nextPump = nextGreenhouseChildren[0] as Item;
    expect(nextPump.title).toBe("Check drip pump");
    expect(nextPump.scheduledFor).toBe("2027-01-01");
    expect(nextPump.dueAt).toBe("2027-01-02T23:59:59.000Z");
    expect(nextPump.daySlot).toBe("afternoon");
    expect(nextPump.description).toBe("- [ ] Flush nozzle\n```txt\n- [x] Keep fence\n```");

    const nextPumpChildren = core.listSubtasks(nextPump.id);
    expect(nextPumpChildren).toHaveLength(1);
    expect(nextPumpChildren[0]?.title).toBe("Rinse filter screen");
    expect(nextPumpChildren[0]?.scheduledFor).toBe("2027-01-01");

    // 4) Subtask dependencies remapped (forward, reverse, and parent->child) while external blocker stays behind
    const nextBalcony = directSubs.find((s) => s.title === "Balcony");
    const nextWrapUp = directSubs.find((s) => s.title === "Lock shed");
    const nextLastExtra = directSubs.find((s) => s.title === "Bed 28");
    if (!nextBalcony || !nextWrapUp || !nextLastExtra) throw new Error("Expected named subtasks");
    expect(nextBalcony.daySlot).toBe("evening");
    expect(nextBalcony.scheduledFor).toBe("2027-01-02");
    expect(nextBalcony.dueAt).toBe("2027-01-03T23:59:59.000Z");
    expect(nextBalcony.blockedByIds).toEqual([nextGreenhouse.id]);
    expect(nextWrapUp.blockedByIds).toEqual([nextLastExtra.id]);
    expect(nextGreenhouse.blockedByIds).toEqual([nextPump.id]);

    // 5) 1-click Undo reverts completion + ALL 33 subtasks cleanly, and Redo restores them all with dependencies intact!
    const spawnBatch = core.listBatches({ limit: 5 })[0];
    if (!spawnBatch) throw new Error("Expected recurring spawn batch");
    core.undoBatch(spawnBatch.batchId);
    expect(core.getItem(parent.id)?.completedAt).toBeNull();
    expect(core.getItem(next.id)).toBeNull();
    expect(core.listSubtasks(next.id)).toHaveLength(0);

    core.redoBatch(spawnBatch.batchId);
    expect(core.getItem(parent.id)?.completedAt).not.toBeNull();
    expect(core.getItem(next.id)?.cycleId).toBe(winter.id);
    expect(core.listSubtasks(next.id)).toHaveLength(31);
    expect(core.getItem(nextBalcony.id)?.blockedByIds).toEqual([nextGreenhouse.id]);
    expect(core.getItem(nextWrapUp.id)?.blockedByIds).toEqual([nextLastExtra.id]);
    expect(core.getItem(nextGreenhouse.id)?.blockedByIds).toEqual([nextPump.id]);

    // 6) Cycle clears when next occurrence moves past cycle endDate (2027-01-31)
    let cur = next;
    for (const day of ["2027-01-02", "2027-01-09", "2027-01-16", "2027-01-23", "2027-01-30"]) {
      cur = completeOn(cur, day);
      if (day === "2027-01-30") {
        expect(cur.scheduledFor).toBe("2027-02-06");
        expect(cur.cycleId).toBeNull();
      } else {
        expect(cur.cycleId).toBe(winter.id);
      }
    }

    // 7) Cycle also clears if the cycle was finished before completion
    today = "2027-01-05";
    const earlyFinish = core.createCycle({
      spaceId: space.id,
      name: "January Sprint",
      startDate: "2027-01-01",
      endDate: "2027-01-31",
    });
    const inFinishedCycle = core.createItem({
      spaceId: space.id,
      cycleId: earlyFinish.id,
      title: "Standup notes",
      scheduledFor: "2027-01-05",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    core.finishCycle(earlyFinish.id, {});
    const afterFinished = completeOn(inFinishedCycle, "2027-01-05");
    expect(afterFinished.scheduledFor).toBe("2027-01-12");
    expect(afterFinished.cycleId).toBeNull();
  });

  it("handles 100 subtasks quickly in one atomic undoable batch", () => {
    today = "2027-01-04";
    const { space } = core.createSpace({ name: "Operations", template: "project" });
    const parent = core.createItem({
      spaceId: space.id,
      title: "Quarterly audit",
      scheduledFor: "2027-01-04",
      repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
    });
    const createdSubs: Item[] = [];
    for (let i = 0; i < 100; i += 1) {
      createdSubs.push(
        core.createItem({
          spaceId: space.id,
          parentId: i > 0 && i % 25 === 0 ? createdSubs[i - 1]?.id : parent.id,
          title: `Check ${String(i + 1).padStart(3, "0")}`,
          description: `- [x] Verify step ${i + 1}`,
          daySlot: i % 3 === 0 ? "morning" : i % 3 === 1 ? "afternoon" : "evening",
        }),
      );
    }

    const t0 = performance.now();
    const next = completeOn(parent, "2027-01-04");
    const elapsedMs = performance.now() - t0;

    expect(next.scheduledFor).toBe("2027-02-04");
    const direct = core.listSubtasks(next.id);
    const nested = direct.flatMap((sub) => core.listSubtasks(sub.id));
    expect(direct.length + nested.length).toBe(100);
    expect([...direct, ...nested].every((s) => s.description.startsWith("- [ ] Verify step"))).toBe(
      true,
    );
    expect(elapsedMs).toBeLessThan(3000);

    // One ⌘Z takes back the next round and all 100 subtasks
    core.undoLatestUserAction();
    expect(core.getItem(parent.id)?.completedAt).toBeNull();
    expect(core.getItem(next.id)).toBeNull();
  });

  it("unchecks checklist boxes in saved templates while Duplicate keeps checked boxes intact", () => {
    const { space } = core.createSpace({ name: "Finance", template: "project" });
    const notes = [
      "- [x] Download the statements",
      "- [X] Match the receipts",
      "  1. [x] Verify totals",
      "```md",
      "- [x] Keep fenced code",
      "```",
    ].join("\n");
    const expectedUnchecked = [
      "- [ ] Download the statements",
      "- [ ] Match the receipts",
      "  1. [ ] Verify totals",
      "```md",
      "- [x] Keep fenced code",
      "```",
    ].join("\n");

    const source = core.createItem({
      spaceId: space.id,
      title: "Close the month",
      description: notes,
    });
    const sourceSub = core.createItem({
      spaceId: space.id,
      parentId: source.id,
      title: "Archive receipts",
      description: "- [x] Export PDF",
    });

    // Save as a template via core API clears checked boxes
    const { template } = core.createSpaceItemTemplate({
      spaceId: space.id,
      name: "Monthly Close",
      title: source.title,
      description: source.description,
      subtasks: [sourceSub.title],
    });
    expect(template.description).toBe(expectedUnchecked);

    // Updating a template also clears checked boxes
    const { template: updatedTemplate } = core.updateSpaceItemTemplate({
      spaceId: space.id,
      templateId: template.id,
      description: "* [x] Updated checked item\n+ [X] Another checked item",
    });
    expect(updatedTemplate.description).toBe(
      "* [ ] Updated checked item\n+ [ ] Another checked item",
    );

    // Instantiating starts with empty boxes
    const instantiated = core.instantiateItemTemplate({
      spaceId: space.id,
      templateId: template.id,
    });
    expect(instantiated.item.description).toBe(
      "* [ ] Updated checked item\n+ [ ] Another checked item",
    );

    // Duplicate KEEPS checked boxes intact in both parent and subtasks
    const dup = core.duplicateItem({ id: source.id, includeSubtasks: true });
    expect(dup.item.description).toBe(notes);
    expect(dup.subtasks[0]?.description).toBe("- [x] Export PDF");
  });

  it("refuses restoring a deleted recurring occurrence from Trash when another occurrence already exists, while allowing normal restores", () => {
    today = "2026-12-26";
    const { space } = core.createSpace({ name: "Plants", template: "life_area" });
    const original = core.createItem({
      spaceId: space.id,
      title: "Water the plants",
      scheduledFor: "2026-12-26",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });

    // Complete -> spawns Jan 2 occurrence
    const firstNext = completeOn(original, "2026-12-26");
    expect(firstNext.scheduledFor).toBe("2027-01-02");

    // Delete Jan 2 occurrence -> moves to Trash
    core.deleteItem(firstNext.id);
    const deleteEvent = core
      .listEvents({ limit: 10 })
      .find((e) => e.action === "item.deleted" && e.entityId === firstNext.id);

    // Reopen original & complete again -> spawns a replacement Jan 2 occurrence
    core.updateItem(original.id, { completedAt: null });
    const replacement = completeOn(original, "2026-12-26");
    expect(replacement.id).not.toBe(firstNext.id);
    expect(replacement.scheduledFor).toBe("2027-01-02");

    // Trying to restore the deleted occurrence from Trash fails with a plain-language CONFLICT
    const expectedDate = formatHumanDateKey("2027-01-02");
    expect(() => core.restoreFromTrash({ entityType: "item", id: firstNext.id })).toThrow(
      B4WorkError,
    );
    expect(() => core.restoreFromTrash({ entityType: "item", id: firstNext.id })).toThrow(
      `there is already an occurrence for ${expectedDate}`,
    );

    // Undoing the deletion event from History also refuses to create a duplicate occurrence
    if (deleteEvent) {
      expect(() => core.undoEvent(deleteEvent.id)).toThrow(
        `there is already an occurrence for ${expectedDate}`,
      );
    }

    // Even if the replacement is moved to another day, restoring the old occurrence for the same round is still refused
    core.updateItem(replacement.id, { scheduledFor: "2027-01-04" });
    expect(() => core.restoreFromTrash({ entityType: "item", id: firstNext.id })).toThrow(
      `there is already an occurrence for ${formatHumanDateKey("2027-01-04")}`,
    );

    // Even if the replacement is completed (spawning Jan 11) and then deleted, restoring the open deleted Jan 2 is refused
    today = "2027-01-04";
    const jan11 = completeOn(replacement, "2027-01-04");
    expect(jan11.scheduledFor).toBe("2027-01-11");
    core.deleteItem(replacement.id);
    expect(() => core.restoreFromTrash({ entityType: "item", id: firstNext.id })).toThrow(
      `there is already an occurrence for ${formatHumanDateKey("2027-01-11")}`,
    );

    // Legitimate restores still succeed:
    // 1) Deleting the only active open occurrence (Jan 11) and restoring it immediately works
    core.deleteItem(jan11.id);
    const restoredOpen = core.restoreFromTrash({ entityType: "item", id: jan11.id });
    expect(restoredOpen.id).toBe(jan11.id);
    expect(core.getItem(jan11.id)?.scheduledFor).toBe("2027-01-11");

    // 2) Restoring a deleted COMPLETED historical occurrence (replacement on Jan 4) while Jan 11 is open works
    const restoredCompleted = core.restoreFromTrash({ entityType: "item", id: replacement.id });
    expect(restoredCompleted.id).toBe(replacement.id);
    expect(core.getItem(replacement.id)?.completedAt).not.toBeNull();

    // 3) Reopening an earlier occurrence while its successor is already open, deleting it, and
    // immediately pressing Undo (or restoring from Trash) still succeeds because no replacement
    // occurrence was created after the deletion
    core.updateItem(replacement.id, { completedAt: null });
    core.deleteItem(replacement.id);
    const undone = core.undoLatestUserAction();
    expect(undone?.status).toBe("undone");
    expect(core.getItem(replacement.id)?.completedAt).toBeNull();
    expect(core.getItem(jan11.id)?.completedAt).toBeNull();
  });

  it("shifts nested open subtasks on Skip this time and supports History undoChange on the skip event", () => {
    today = "2026-12-28";
    const { space } = core.createSpace({ name: "Accounting", template: "project" });
    const parent = core.createItem({
      spaceId: space.id,
      title: "Close the month",
      scheduledFor: "2026-12-28",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    const receipts = core.createItem({
      spaceId: space.id,
      parentId: parent.id,
      title: "Collect the receipts",
      scheduledFor: "2026-12-28",
      dueAt: "2026-12-29T23:59:59.000Z",
    });
    const nestedScan = core.createItem({
      spaceId: space.id,
      parentId: receipts.id,
      title: "Scan paper slips",
      scheduledFor: "2026-12-27",
    });

    const skipped = core.skipRecurringOccurrence(parent.id);
    expect(skipped.scheduledFor).toBe("2027-01-04");
    expect(core.getItem(receipts.id)?.scheduledFor).toBe("2027-01-04");
    expect(core.getItem(receipts.id)?.dueAt).toBe("2027-01-05T23:59:59.000Z");
    expect(core.getItem(nestedScan.id)?.scheduledFor).toBe("2027-01-03");

    // Single-row History undoChange on the parent's skip event reverts parent AND shifted subtasks
    const skipEv = core
      .listEvents({ limit: 10 })
      .find((e) => e.action === "item.updated" && e.entityId === parent.id);
    if (!skipEv) throw new Error("Expected skip event");
    core.undoChange(skipEv.id);
    expect(core.getItem(parent.id)?.scheduledFor).toBe("2026-12-28");
    expect(core.getItem(receipts.id)?.scheduledFor).toBe("2026-12-28");
    expect(core.getItem(receipts.id)?.dueAt).toBe("2026-12-29T23:59:59.000Z");
    expect(core.getItem(nestedScan.id)?.scheduledFor).toBe("2026-12-27");
  });

  it("reports endedRepeat accurately when canceling or archiving open repeating items and never for already-closed ones (#32)", () => {
    const work = core.createSpace({ name: "Work", template: "project" });
    const blank = core.createSpace({ name: "Blank", template: "blank" });
    const statusOf = (group: string) => {
      const found = work.statuses.find((s) => s.group === group);
      if (!found) throw new Error(`Missing ${group} status`);
      return found;
    };
    const todo = statusOf("todo");
    const done = statusOf("done");
    const canceled = statusOf("canceled");
    const weekly: RepeatRule = { frequency: "weekly", interval: 1, from: "scheduled" };
    const daily: RepeatRule = { frequency: "daily", interval: 1, from: "scheduled" };

    // 1. Canceling an open repeating item ends the repeat, spawns no successor, and sets endedRepeat
    const plants = core.createItem({
      spaceId: work.space.id,
      title: "Water the plants",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    const cancelEffects = createItemUpdateEffects();
    core.updateItem(plants.id, { statusId: canceled.id }, { itemEffects: cancelEffects });
    expect(cancelEffects.endedRepeat).toBe(true);
    expect(cancelEffects.endedRepeatCount).toBe(1);
    expect(
      core.listItems({ spaceId: work.space.id, includeCompleted: true, includeArchived: true }),
    ).toHaveLength(1);

    // 2. Archiving an already-canceled repeating item by moving to Blank Space does NOT fire endedRepeat again
    const moveCanceledEffects = createItemUpdateEffects();
    core.updateItem(plants.id, { spaceId: blank.space.id }, { itemEffects: moveCanceledEffects });
    expect(moveCanceledEffects.archivedBecauseNoCanceledStatus).toBe(true);
    expect(moveCanceledEffects.endedRepeat).toBe(false);
    expect(moveCanceledEffects.endedRepeatCount).toBe(0);

    // Moving back to Work restores it as canceled (still not endedRepeat), then reopening + completing spawns next
    const backEffects = createItemUpdateEffects();
    core.updateItem(plants.id, { spaceId: work.space.id }, { itemEffects: backEffects });
    expect(backEffects.endedRepeat).toBe(false);
    core.updateItem(plants.id, { statusId: todo.id });
    const afterReopen = completeOn(core.getItem(plants.id) as Item, "2026-12-28");
    expect(afterReopen.scheduledFor).toBe("2027-01-04");

    // 3. Archiving an already-done repeating item does NOT fire endedRepeat (its next occurrence was already made)
    const archiveDoneEffects = createItemUpdateEffects();
    core.updateItem(plants.id, { archivedAt: core.nowIso() }, { itemEffects: archiveDoneEffects });
    expect(archiveDoneEffects.endedRepeat).toBe(false);
    expect(archiveDoneEffects.endedRepeatCount).toBe(0);

    // Moving an already-done repeating item to Canceled also does NOT fire endedRepeat
    const doneAgain = core.createItem({
      spaceId: work.space.id,
      title: "Pay utilities",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    core.updateItem(doneAgain.id, { statusId: done.id });
    const cancelDoneEffects = createItemUpdateEffects();
    core.updateItem(doneAgain.id, { statusId: canceled.id }, { itemEffects: cancelDoneEffects });
    expect(cancelDoneEffects.endedRepeat).toBe(false);
    expect(cancelDoneEffects.endedRepeatCount).toBe(0);

    // 4. Archiving an open repeating item sets endedRepeat, spawns no successor, and Undo restores repeat behavior
    const cat = core.createItem({
      spaceId: work.space.id,
      title: "Feed the cat",
      scheduledFor: "2026-12-22",
      repeatRule: daily,
    });
    const archiveEffects = createItemUpdateEffects();
    core.updateItem(
      cat.id,
      { archivedAt: core.nowIso(), waitingOn: null },
      { batchId: "archive-cat", itemEffects: archiveEffects },
    );
    expect(archiveEffects.endedRepeat).toBe(true);
    expect(archiveEffects.endedRepeatCount).toBe(1);
    expect(
      core
        .listItems({ spaceId: work.space.id, includeCompleted: true, includeArchived: true })
        .filter((i) => i.title === "Feed the cat"),
    ).toHaveLength(1);

    // Canceling an already-archived repeating item does NOT fire endedRepeat again
    const cancelArchivedEffects = createItemUpdateEffects();
    core.updateItem(cat.id, { statusId: canceled.id }, { itemEffects: cancelArchivedEffects });
    expect(cancelArchivedEffects.endedRepeat).toBe(false);
    expect(cancelArchivedEffects.endedRepeatCount).toBe(0);

    // Undo restores the archived repeating item cleanly
    const restoreBatch = core.createItem({
      spaceId: work.space.id,
      title: "Walk the dog",
      scheduledFor: "2026-12-22",
      repeatRule: daily,
    });
    core.updateItem(restoreBatch.id, { archivedAt: core.nowIso() }, { batchId: "undo-dog" });
    core.undoBatch("undo-dog");
    expect(core.getItem(restoreBatch.id)?.archivedAt).toBeNull();
    const nextDog = completeOn(core.getItem(restoreBatch.id) as Item, "2026-12-22");
    expect(nextDog.scheduledFor).toBe("2026-12-23");

    // 5. Completing + archiving in one patch does NOT spawn a next occurrence and reports endedRepeat
    const combo = core.createItem({
      spaceId: work.space.id,
      title: "Take vitamins",
      scheduledFor: "2026-12-22",
      repeatRule: daily,
    });
    const comboEffects = createItemUpdateEffects();
    core.updateItem(
      combo.id,
      { completedAt: core.nowIso(), archivedAt: core.nowIso() },
      { itemEffects: comboEffects },
    );
    expect(comboEffects.endedRepeat).toBe(true);
    expect(comboEffects.endedRepeatCount).toBe(1);
    expect(
      core
        .listItems({ spaceId: work.space.id, includeCompleted: false })
        .filter((i) => i.title === "Take vitamins"),
    ).toHaveLength(0);

    // 6. Legacy cascading repeating subtasks are counted once without double-counting in bulkUpdateItems
    const parent = core.createItem({ spaceId: work.space.id, title: "House chores" });
    const repSub = core.createItem({
      spaceId: work.space.id,
      parentId: parent.id,
      title: "Clean filter",
      scheduledFor: "2026-12-22",
    });
    core.conn.db
      .prepare("UPDATE items SET repeat_rule_json = ? WHERE id = ?")
      .run(JSON.stringify(weekly), repSub.id);
    const bulkRes = core.bulkUpdateItems({
      ids: [parent.id, repSub.id],
      patch: { archivedAt: core.nowIso() },
    });
    expect(bulkRes.endedRepeatCount).toBe(1);
  });

  it("never resurrects repeat series when completing archived/canceled items or sending hybrid canceled+completedAt patches", () => {
    const work = core.createSpace({ name: "Work", template: "project" });
    const done = work.statuses.find((s) => s.group === "done");
    const canceled = work.statuses.find((s) => s.group === "canceled");
    if (!done || !canceled) throw new Error("Missing statuses");
    const weekly: RepeatRule = { frequency: "weekly", interval: 1, from: "scheduled" };

    // 1. Hybrid { statusId: canceled, completedAt: now } never persists completedAt and spawns nothing
    const hybrid = core.createItem({
      spaceId: work.space.id,
      title: "Hybrid cancel repeat",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    const updatedHybrid = core.updateItem(hybrid.id, {
      statusId: canceled.id,
      completedAt: core.nowIso(),
    });
    expect(updatedHybrid.statusId).toBe(canceled.id);
    expect(updatedHybrid.completedAt).toBeNull();
    expect(
      core
        .listItems({ spaceId: work.space.id, includeCompleted: false })
        .filter((i) => i.title === "Hybrid cancel repeat"),
    ).toHaveLength(0);

    // Also holds in a Space with a canceled status and NO done status
    const noDoneSpace = core.createSpace({ name: "NoDone", template: "blank" });
    const blankDone = noDoneSpace.statuses.find((s) => s.group === "done");
    const blankTodo = noDoneSpace.statuses.find((s) => s.group === "todo");
    if (!blankDone || !blankTodo) throw new Error("Missing blank statuses");
    core.deleteStatus(blankDone.id, blankTodo.id);
    const noDoneCanceled = core.createStatus({
      spaceId: noDoneSpace.space.id,
      name: "Dropped",
      group: "canceled",
    });
    const noDoneItem = core.createItem({
      spaceId: noDoneSpace.space.id,
      title: "No done space item",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    const noDoneUpdated = core.updateItem(noDoneItem.id, {
      statusId: noDoneCanceled.id,
      completedAt: core.nowIso(),
    });
    expect(noDoneUpdated.statusId).toBe(noDoneCanceled.id);
    expect(noDoneUpdated.completedAt).toBeNull();

    // 2. Completing a canceled repeating item (like clicking CompleteButton / toggleDone) never resurrects the series
    const canceledRep = core.createItem({
      spaceId: work.space.id,
      title: "Canceled weekly check",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    core.updateItem(canceledRep.id, { statusId: canceled.id });
    const completedFromCanceled = core.updateItem(canceledRep.id, { completedAt: core.nowIso() });
    expect(completedFromCanceled.statusId).toBe(done.id);
    expect(completedFromCanceled.completedAt).not.toBeNull();
    expect(
      core
        .listItems({ spaceId: work.space.id, includeCompleted: false })
        .filter((i) => i.title === "Canceled weekly check"),
    ).toHaveLength(0);

    // 3. Completing an archived repeating item (staying archived OR unarchiving in the same patch) never spawns a successor
    const archivedRep = core.createItem({
      spaceId: work.space.id,
      title: "Archived weekly check",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    core.updateItem(archivedRep.id, { archivedAt: core.nowIso() });
    core.updateItem(archivedRep.id, { completedAt: core.nowIso() });
    expect(
      core
        .listItems({ spaceId: work.space.id, includeCompleted: false })
        .filter((i) => i.title === "Archived weekly check"),
    ).toHaveLength(0);

    const archivedUnarchiveComplete = core.createItem({
      spaceId: work.space.id,
      title: "Unarchive complete repeat",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    core.updateItem(archivedUnarchiveComplete.id, { archivedAt: core.nowIso() });
    core.updateItem(archivedUnarchiveComplete.id, {
      archivedAt: null,
      statusId: done.id,
    });
    expect(
      core
        .listItems({ spaceId: work.space.id, includeCompleted: false })
        .filter((i) => i.title === "Unarchive complete repeat"),
    ).toHaveLength(0);
  });

  it("rejects repeatRule on subtasks and reparenting repeating items, and omits canceled subtasks on recurring spawn", () => {
    const work = core.createSpace({ name: "Operations", template: "project" });
    const done = work.statuses.find((s) => s.group === "done");
    const canceled = work.statuses.find((s) => s.group === "canceled");
    if (!done || !canceled) throw new Error("Missing statuses");
    const weekly: RepeatRule = { frequency: "weekly", interval: 1, from: "scheduled" };

    const parent = core.createItem({
      spaceId: work.space.id,
      title: "Weekly release",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });

    // Rejects creating a subtask with a repeatRule
    expect(() =>
      core.createItem({
        spaceId: work.space.id,
        parentId: parent.id,
        title: "Repeating subtask",
        scheduledFor: "2026-12-22",
        repeatRule: weekly,
      }),
    ).toThrow(/subtasks can't repeat/i);

    // Rejects adding a repeatRule to an existing subtask
    const normalSub = core.createItem({
      spaceId: work.space.id,
      parentId: parent.id,
      title: "Run smoke tests",
    });
    expect(() => core.updateItem(normalSub.id, { repeatRule: weekly })).toThrow(
      /subtasks can't repeat/i,
    );

    // Rejects reparenting an existing repeating item without clearing repeatRule: null
    const standaloneRepeat = core.createItem({
      spaceId: work.space.id,
      title: "Standalone repeating item",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    expect(() => core.updateItem(standaloneRepeat.id, { parentId: parent.id })).toThrow(
      /subtasks can't repeat/i,
    );
    // Clearing repeatRule: null in the same patch succeeds cleanly
    const reparented = core.updateItem(standaloneRepeat.id, {
      parentId: parent.id,
      repeatRule: null,
    });
    expect(reparented.parentId).toBe(parent.id);
    expect(reparented.repeatRule).toBeNull();

    // Canceled subtasks (and their children) are excluded when the repeating parent spawns its next round
    const doneSub = core.createItem({
      spaceId: work.space.id,
      parentId: parent.id,
      title: "Check changelog",
      statusId: done.id,
    });
    const canceledSub = core.createItem({
      spaceId: work.space.id,
      parentId: parent.id,
      title: "Dropped subtask",
      statusId: canceled.id,
    });
    core.createItem({
      spaceId: work.space.id,
      parentId: canceledSub.id,
      title: "Nested under dropped",
    });

    const next = completeOn(parent, "2026-12-22");
    const spawnedTitles = core.listSubtasks(next.id).map((s) => s.title);
    expect(spawnedTitles).toEqual([normalSub.title, standaloneRepeat.title, doneSub.title]);
    expect(spawnedTitles).not.toContain("Dropped subtask");
    expect(spawnedTitles).not.toContain("Nested under dropped");
  });

  it("refuses skipRecurringOccurrence on canceled, archived, and completed items (#32)", () => {
    const work = core.createSpace({ name: "Work", template: "project" });
    const todo = work.statuses.find((s) => s.group === "todo");
    const done = work.statuses.find((s) => s.group === "done");
    const canceled = work.statuses.find((s) => s.group === "canceled");
    if (!todo || !done || !canceled) throw new Error("Missing statuses");
    const commands = new CommandRegistry(core);
    const weekly: RepeatRule = { frequency: "weekly", interval: 1, from: "scheduled" };

    const item = core.createItem({
      spaceId: work.space.id,
      title: "Water the plants",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });

    // Canceled
    core.updateItem(item.id, { statusId: canceled.id });
    expect(() => core.skipRecurringOccurrence(item.id)).toThrow(
      /Cannot skip an occurrence on a canceled item/,
    );
    expect(() =>
      commands.validateProposalCommand("items.skip_occurrence", { id: item.id }),
    ).toThrow(/canceled item/);
    expect(core.getItem(item.id)?.scheduledFor).toBe("2026-12-28");

    // Reopening makes skipping work again
    core.updateItem(item.id, { statusId: todo.id });
    expect(core.skipRecurringOccurrence(item.id).scheduledFor).toBe("2027-01-04");

    // Archived
    core.updateItem(item.id, { archivedAt: core.nowIso() });
    expect(() => core.skipRecurringOccurrence(item.id)).toThrow(
      /Cannot skip an occurrence on an archived item/,
    );

    // Completed
    const completed = core.createItem({
      spaceId: work.space.id,
      title: "Pay rent",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    core.updateItem(completed.id, { statusId: done.id });
    expect(() => core.skipRecurringOccurrence(completed.id)).toThrow(
      /Cannot skip an occurrence on a completed item/,
    );
  });

  it("reports endedRepeatCount across bulkUpdateItems, reorderItems, and welcomeBackClear (#32)", () => {
    const work = core.createSpace({ name: "Work", template: "project" });
    const done = work.statuses.find((s) => s.group === "done");
    const canceled = work.statuses.find((s) => s.group === "canceled");
    if (!done || !canceled) throw new Error("Missing statuses");
    const weekly: RepeatRule = { frequency: "weekly", interval: 1, from: "scheduled" };

    // Bulk update across 3 open repeating, 1 already-done repeating, 1 already-canceled repeating, 2 non-repeating
    const r1 = core.createItem({ spaceId: work.space.id, title: "R1", repeatRule: weekly });
    const r2 = core.createItem({ spaceId: work.space.id, title: "R2", repeatRule: weekly });
    const r3 = core.createItem({ spaceId: work.space.id, title: "R3", repeatRule: weekly });
    const rDone = core.createItem({
      spaceId: work.space.id,
      title: "R Done",
      scheduledFor: "2026-12-22",
      repeatRule: weekly,
    });
    core.updateItem(rDone.id, { statusId: done.id });
    const rCanceled = core.createItem({
      spaceId: work.space.id,
      title: "R Canceled",
      repeatRule: weekly,
      statusId: canceled.id,
    });
    const plain1 = core.createItem({ spaceId: work.space.id, title: "Plain 1" });
    const plain2 = core.createItem({ spaceId: work.space.id, title: "Plain 2" });

    const bulk = core.bulkUpdateItems({
      ids: [r1.id, r2.id, r3.id, rDone.id, rCanceled.id, plain1.id, plain2.id],
      patch: { archivedAt: core.nowIso() },
    });
    expect(bulk.endedRepeatCount).toBe(3);

    // Kanban reorder moving open repeating card into Canceled (while also re-keying an existing canceled repeating card)
    const openCard = core.createItem({
      spaceId: work.space.id,
      title: "Water the plants",
      scheduledFor: "2026-12-28",
      repeatRule: weekly,
    });
    const alreadyCanceledCard = core.createItem({
      spaceId: work.space.id,
      title: "Old weekly",
      statusId: canceled.id,
      repeatRule: weekly,
    });
    const reorderEffects = createItemUpdateEffects();
    core.reorderItems(
      {
        spaceId: work.space.id,
        moves: [
          { id: alreadyCanceledCard.id, statusId: canceled.id, position: "a0" },
          { id: openCard.id, statusId: canceled.id, position: "a1" },
        ],
      },
      { itemEffects: reorderEffects },
    );
    expect(reorderEffects.endedRepeat).toBe(true);
    expect(reorderEffects.endedRepeatCount).toBe(1);

    // welcomeBackClear drop_all reports endedRepeatCount only for open repeating rollover items
    core.createItem({
      spaceId: work.space.id,
      title: "Late repeating 1",
      scheduledFor: "2026-12-20",
      repeatRule: weekly,
    });
    core.createItem({
      spaceId: work.space.id,
      title: "Late repeating 2",
      scheduledFor: "2026-12-21",
      repeatRule: weekly,
    });
    core.createItem({
      spaceId: work.space.id,
      title: "Late one-off",
      scheduledFor: "2026-12-21",
    });

    const parked = core.welcomeBackClear({ action: "park_later", dateKey: "2026-12-22" });
    expect(parked.endedRepeatCount).toBeUndefined();
    core.undoBatch(parked.batchId);

    const dropped = core.welcomeBackClear({ action: "drop_all", dateKey: "2026-12-22" });
    expect(dropped.count).toBe(3);
    expect(dropped.endedRepeatCount).toBe(2);
  });

  describe("Preserving Space and Today order across rounds (#150)", () => {
    it("keeps Today order and Space order across multiple days when 5 daily routines are ticked out of order", () => {
      today = "2026-12-22";
      const { space, statuses } = core.createSpace({ name: "Routines", template: "life_area" });
      const todo = statuses.find((s) => s.isDefault) ?? statuses.find((s) => s.group === "todo");
      const done = statuses.find((s) => s.group === "done");
      if (!todo || !done) throw new Error("Expected statuses");

      const daily: RepeatRule = { frequency: "daily", interval: 1, from: "scheduled" };
      const created = [
        "Read 20 pages",
        "Lock the shed",
        "Feed the cat",
        "Water the plants",
        "Stretch",
      ].map((title) =>
        core.createItem({
          spaceId: space.id,
          statusId: todo.id,
          title,
          scheduledFor: "2026-12-22",
          repeatRule: daily,
        }),
      );
      const byTitle = new Map(created.map((it) => [it.title, it]));
      const idOf = (title: string) => {
        const it = byTitle.get(title);
        if (!it) throw new Error(`Missing ${title}`);
        return it.id;
      };

      // Put the Space in a distinct order from Today (Lock the shed first)
      const spaceOrder = [
        "Lock the shed",
        "Stretch",
        "Feed the cat",
        "Water the plants",
        "Read 20 pages",
      ];
      core.reorderItems({
        spaceId: space.id,
        moves: spaceOrder.map((title, idx) => ({
          id: idOf(title),
          statusId: todo.id,
          position: `a${idx}`,
        })),
      });

      // Put Day 1 on Today in the routine order (Stretch first)
      const routineOrder = [
        "Stretch",
        "Feed the cat",
        "Water the plants",
        "Read 20 pages",
        "Lock the shed",
      ];
      core.reorderTodayItems({
        dateKey: "2026-12-22",
        moves: routineOrder.map((title, idx) => ({ id: idOf(title), position: `a${idx}` })),
      });

      // Today order never changes the Space order
      expect(
        core
          .listItems({ spaceId: space.id, statusId: todo.id, includeCompleted: false })
          .map((i) => i.title),
      ).toEqual(spaceOrder);
      expect(core.getTodaySummary("2026-12-22").scheduledItems.map((i) => i.title)).toEqual(
        routineOrder,
      );

      // A one-off item already planned for Day 2 stays after the carried routines
      core.createItem({
        spaceId: space.id,
        title: "Buy milk",
        scheduledFor: "2026-12-23",
      });

      // Tick all 5 daily items on Day 1 in scrambled order
      const scrambledDay1 = [
        "Read 20 pages",
        "Lock the shed",
        "Feed the cat",
        "Water the plants",
        "Stretch",
      ];
      for (const title of scrambledDay1) {
        core.updateItem(idOf(title), { statusId: done.id });
      }

      // Another one-off item added later on Day 2 also goes after the routines
      core.createItem({
        spaceId: space.id,
        title: "Call the bank",
        scheduledFor: "2026-12-23",
      });

      // Day 2 Today starts in the exact Day 1 routine order, with new Day 2 items after them
      const day2Items = core.getTodaySummary("2026-12-23").scheduledItems;
      expect(day2Items.map((i) => i.title)).toEqual([...routineOrder, "Buy milk", "Call the bank"]);

      // Space list preserves the exact Space order (not Today's order and not tick order!)
      expect(
        core
          .listItems({ spaceId: space.id, statusId: todo.id, includeCompleted: false })
          .filter((i) => i.repeatRule !== null)
          .map((i) => i.title),
      ).toEqual(spaceOrder);

      // Day 2 -> Day 3: without reordering Day 2, tick in another scrambled order -> Day 3 keeps it too!
      today = "2026-12-23";
      const day2ByTitle = new Map(day2Items.map((i) => [i.title, i]));
      for (const title of [
        "Water the plants",
        "Stretch",
        "Lock the shed",
        "Read 20 pages",
        "Feed the cat",
      ]) {
        const item = day2ByTitle.get(title);
        if (!item) throw new Error(`Missing Day 2 ${title}`);
        core.updateItem(item.id, { statusId: done.id });
      }

      expect(core.getTodaySummary("2026-12-24").scheduledItems.map((i) => i.title)).toEqual(
        routineOrder,
      );
      expect(
        core
          .listItems({ spaceId: space.id, statusId: todo.id, includeCompleted: false })
          .filter((i) => i.repeatRule !== null)
          .map((i) => i.title),
      ).toEqual(spaceOrder);
    });

    it("preserves Time of day slot order, Space top position for weekly/monthly/no-Space items, manual Day 2 items, and weekly+daily merges", () => {
      today = "2026-12-22";
      const { space, statuses } = core.createSpace({ name: "Home", template: "project" });
      const backlog = statuses.find((s) => s.isDefault) ?? statuses[0];
      const inProgress = statuses.find((s) => s.group === "in_progress");
      const done = statuses.find((s) => s.group === "done");
      if (!backlog || !inProgress || !done) throw new Error("Expected statuses");

      const daily: RepeatRule = { frequency: "daily", interval: 1, from: "scheduled" };
      const weekly: RepeatRule = { frequency: "weekly", interval: 1, from: "scheduled" };
      const monthly: RepeatRule = { frequency: "monthly", interval: 1, from: "scheduled" };

      // Time-of-day routines across morning, afternoon, evening
      const m2 = core.createItem({
        spaceId: space.id,
        title: "Feed the cat",
        scheduledFor: "2026-12-22",
        daySlot: "morning",
        repeatRule: daily,
      });
      const m1 = core.createItem({
        spaceId: space.id,
        title: "Stretch",
        scheduledFor: "2026-12-22",
        daySlot: "morning",
        repeatRule: daily,
      });
      const a2 = core.createItem({
        spaceId: space.id,
        title: "Water the plants",
        scheduledFor: "2026-12-22",
        daySlot: "afternoon",
        repeatRule: daily,
      });
      const a1 = core.createItem({
        spaceId: space.id,
        title: "Walk",
        scheduledFor: "2026-12-22",
        daySlot: "afternoon",
        repeatRule: daily,
      });
      const e2 = core.createItem({
        spaceId: space.id,
        title: "Lock the shed",
        scheduledFor: "2026-12-22",
        daySlot: "evening",
        repeatRule: daily,
      });
      const e1 = core.createItem({
        spaceId: space.id,
        title: "Read 20 pages",
        scheduledFor: "2026-12-22",
        daySlot: "evening",
        repeatRule: daily,
      });

      // Reorder Day 1 across all three Time-of-day slots
      core.reorderTodayItems({
        dateKey: "2026-12-22",
        moves: [
          { id: m1.id, position: "aV" },
          { id: m2.id, position: "aW" },
          { id: a1.id, position: "aX" },
          { id: a2.id, position: "aY" },
          { id: e1.id, position: "aZ" },
          { id: e2.id, position: "b00" },
        ],
      });

      // Tick in scrambled order across slots
      for (const item of [e2, a2, m2, e1, a1, m1]) {
        core.updateItem(item.id, { statusId: done.id });
      }

      // New items added to Morning and Evening on Day 2 come after carried routines in their slots
      core.createItem({
        spaceId: space.id,
        title: "Dentist call",
        scheduledFor: "2026-12-23",
        daySlot: "morning",
      });
      core.createItem({
        spaceId: space.id,
        title: "Pack suitcase",
        scheduledFor: "2026-12-23",
        daySlot: "evening",
      });

      const day2 = core.getTodaySummary("2026-12-23").scheduledItems;
      expect(day2.filter((i) => i.daySlot === "morning").map((i) => i.title)).toEqual([
        "Stretch",
        "Feed the cat",
        "Dentist call",
      ]);
      expect(day2.filter((i) => i.daySlot === "afternoon").map((i) => i.title)).toEqual([
        "Walk",
        "Water the plants",
      ]);
      expect(day2.filter((i) => i.daySlot === "evening").map((i) => i.title)).toEqual([
        "Read 20 pages",
        "Lock the shed",
        "Pack suitcase",
      ]);

      // Weekly and monthly items dragged to the top of their Space stay at the top when completed
      const topSpace = core.createSpace({ name: "Admin", template: "project" });
      const topDefault = topSpace.statuses.find((s) => s.isDefault) ?? topSpace.statuses[0];
      const topInProg = topSpace.statuses.find((s) => s.group === "in_progress");
      const topDone = topSpace.statuses.find((s) => s.group === "done");
      if (!topDefault || !topInProg || !topDone) throw new Error("Expected statuses");

      const regular1 = core.createItem({
        spaceId: topSpace.space.id,
        statusId: topDefault.id,
        title: "Regular 1",
      });
      const regular2 = core.createItem({
        spaceId: topSpace.space.id,
        statusId: topDefault.id,
        title: "Regular 2",
      });
      const weeklyItem = core.createItem({
        spaceId: topSpace.space.id,
        statusId: topDefault.id,
        title: "Weekly review",
        scheduledFor: "2026-12-22",
        repeatRule: weekly,
      });
      const monthlyItem = core.createItem({
        spaceId: topSpace.space.id,
        statusId: topDefault.id,
        title: "Pay rent",
        scheduledFor: "2026-12-22",
        repeatRule: monthly,
      });
      core.reorderItems({
        spaceId: topSpace.space.id,
        moves: [
          { id: weeklyItem.id, statusId: topDefault.id, position: "a0" },
          { id: monthlyItem.id, statusId: topDefault.id, position: "a1" },
        ],
      });

      core.updateItem(weeklyItem.id, { statusId: topDone.id });
      core.updateItem(monthlyItem.id, { statusId: topDone.id });

      expect(
        core
          .listItems({
            spaceId: topSpace.space.id,
            statusId: topDefault.id,
            includeCompleted: false,
          })
          .map((i) => i.title),
      ).toEqual(["Weekly review", "Pay rent", regular1.title, regular2.title]);

      // Completing an item from In Progress whose position matches a key already in Backlog avoids collision
      const inProgRepeat = core.createItem({
        spaceId: topSpace.space.id,
        statusId: topInProg.id,
        title: "In-progress repeat",
        scheduledFor: "2026-12-22",
        repeatRule: weekly,
        position: regular1.position,
      });
      core.updateItem(inProgRepeat.id, { statusId: topDone.id });
      const spawnedFromInProg = core
        .listItems({ spaceId: topSpace.space.id, statusId: topDefault.id, includeCompleted: false })
        .find((i) => i.title === "In-progress repeat");
      expect(spawnedFromInProg).toBeDefined();
      expect(spawnedFromInProg?.position).not.toBe(regular1.position);
      expect(
        (spawnedFromInProg?.position ?? "") > regular1.position &&
          (spawnedFromInProg?.position ?? "") < regular2.position,
      ).toBe(true);

      // Untargeted (Personal) repeating items also preserve exact position and never collide on completion
      const personal1 = core.createItem({
        title: "Personal first",
        scheduledFor: "2026-12-22",
        repeatRule: daily,
        position: "a0",
      });
      core.createItem({
        title: "Personal second",
        scheduledFor: "2026-12-22",
        position: "a1",
      });
      core.updateItem(personal1.id, { completedAt: core.nowIso() });
      const personalOpen = core.listItems({
        spaceId: personal1.spaceId,
        includeCompleted: false,
      });
      expect(personalOpen.map((i) => i.title)).toEqual(["Personal first", "Personal second"]);
      expect(personalOpen[0]?.position).toBe("a0");

      // Day 2 already has manually ordered items -> carried routines keep their relative order after them
      const dayA = "2027-01-04";
      const dayB = "2027-01-05";
      today = dayA;
      const rA = core.createItem({
        spaceId: space.id,
        title: "Routine A",
        scheduledFor: dayA,
        repeatRule: daily,
      });
      const rB = core.createItem({
        spaceId: space.id,
        title: "Routine B",
        scheduledFor: dayA,
        repeatRule: daily,
      });
      const rC = core.createItem({
        spaceId: space.id,
        title: "Routine C",
        scheduledFor: dayA,
        repeatRule: daily,
      });
      core.reorderTodayItems({
        dateKey: dayA,
        moves: [
          { id: rA.id, position: "aV" },
          { id: rB.id, position: "aW" },
          { id: rC.id, position: "aX" },
        ],
      });
      const manual1 = core.createItem({
        spaceId: space.id,
        title: "Manual 1",
        scheduledFor: dayB,
      });
      const manual2 = core.createItem({
        spaceId: space.id,
        title: "Manual 2",
        scheduledFor: dayB,
      });
      core.reorderTodayItems({
        dateKey: dayB,
        moves: [
          { id: manual1.id, position: "aV" },
          { id: manual2.id, position: "aW" },
        ],
      });
      // Tick in reverse order: C, A, B
      core.updateItem(rC.id, { statusId: done.id });
      core.updateItem(rA.id, { statusId: done.id });
      core.updateItem(rB.id, { statusId: done.id });
      expect(core.getTodaySummary(dayB).scheduledItems.map((i) => i.title)).toEqual([
        "Manual 1",
        "Manual 2",
        "Routine A",
        "Routine B",
        "Routine C",
      ]);

      // Weekly + daily routines ordered together on Monday reunite in the same order next Monday
      const mon1 = "2027-01-11";
      const mon2 = "2027-01-18";
      today = mon1;
      const wDaily1 = core.createItem({
        spaceId: space.id,
        title: "Morning stretch",
        scheduledFor: mon1,
        repeatRule: daily,
      });
      const wWeekly = core.createItem({
        spaceId: space.id,
        title: "Take out bins",
        scheduledFor: mon1,
        repeatRule: weekly,
      });
      const wDaily2 = core.createItem({
        spaceId: space.id,
        title: "Evening read",
        scheduledFor: mon1,
        repeatRule: daily,
      });
      core.reorderTodayItems({
        dateKey: mon1,
        moves: [
          { id: wDaily1.id, position: "aV" },
          { id: wWeekly.id, position: "aW" },
          { id: wDaily2.id, position: "aX" },
        ],
      });
      core.updateItem(wWeekly.id, { statusId: done.id });
      let curD1 = wDaily1;
      let curD2 = wDaily2;
      for (const day of [
        "2027-01-11",
        "2027-01-12",
        "2027-01-13",
        "2027-01-14",
        "2027-01-15",
        "2027-01-16",
        "2027-01-17",
      ]) {
        curD2 = completeOn(curD2, day);
        curD1 = completeOn(curD1, day);
      }
      expect(core.getTodaySummary(mon2).scheduledItems.map((i) => i.title)).toEqual([
        "Morning stretch",
        "Take out bins",
        "Evening read",
      ]);
    });

    it("restores both items and their exact Space and Today places on Undo and Redo (⌘Z, out-of-order batch undo, History undoChange, and per_space agent undo)", () => {
      today = "2026-12-22";
      const { space, statuses } = core.createSpace({ name: "Daily", template: "life_area" });
      const todo = statuses.find((s) => s.isDefault) ?? statuses.find((s) => s.group === "todo");
      const done = statuses.find((s) => s.group === "done");
      if (!todo || !done) throw new Error("Expected statuses");

      const daily: RepeatRule = { frequency: "daily", interval: 1, from: "scheduled" };
      const anchor = core.createItem({
        spaceId: space.id,
        statusId: todo.id,
        title: "Anchor item",
      });
      const read = core.createItem({
        spaceId: space.id,
        statusId: todo.id,
        title: "Read 20 pages",
        scheduledFor: "2026-12-22",
        repeatRule: daily,
      });
      const stretch = core.createItem({
        spaceId: space.id,
        statusId: todo.id,
        title: "Stretch",
        scheduledFor: "2026-12-22",
        repeatRule: daily,
      });

      // Drag Stretch to the very top of Space (before Anchor item and Read 20 pages)
      core.reorderItems({
        spaceId: space.id,
        moves: [
          { id: stretch.id, statusId: todo.id, position: "a0" },
          { id: anchor.id, statusId: todo.id, position: "a1" },
          { id: read.id, statusId: todo.id, position: "a2" },
        ],
      });
      // Order Day 1 Today as [Stretch, Read 20 pages]
      core.reorderTodayItems({
        dateKey: "2026-12-22",
        moves: [
          { id: stretch.id, position: "aV" },
          { id: read.id, position: "aW" },
        ],
      });

      // Tick Read 20 pages first, then Stretch
      core.updateItem(read.id, { statusId: done.id }, { batchId: "tick-read" });
      core.updateItem(stretch.id, { statusId: done.id }, { batchId: "tick-stretch" });

      const stretchNext = core
        .listItems({ spaceId: space.id, statusId: todo.id, includeCompleted: false })
        .find((i) => i.title === "Stretch");
      const readNext = core
        .listItems({ spaceId: space.id, statusId: todo.id, includeCompleted: false })
        .find((i) => i.title === "Read 20 pages");
      if (!stretchNext || !readNext) throw new Error("Expected spawned items");

      expect(stretchNext.position).toBe("a0");
      expect(readNext.position).toBe("a2");
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
        "Read 20 pages",
      ]);

      // 1. ⌘Z undoes ticking Stretch: removes Stretch2 from Space & Day 2 todayOrder, restores Stretch at "a0" and Day 1 #1
      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(core.getItem(stretchNext.id)).toBeNull();
      expect(core.getItem(stretch.id)).toMatchObject({
        statusId: todo.id,
        completedAt: null,
        position: "a0",
      });
      expect(
        core
          .listItems({ spaceId: space.id, statusId: todo.id, includeCompleted: false })
          .map((i) => i.title),
      ).toEqual(["Stretch", "Anchor item", "Read 20 pages"]);
      expect(core.getTodaySummary("2026-12-22").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
        "Read 20 pages",
      ]);
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Read 20 pages",
      ]);
      const day2BucketAfterUndo = JSON.parse(
        (
          core.conn.db
            .prepare("SELECT value_json FROM app_state WHERE key = 'today_order'")
            .get() as { value_json: string }
        ).value_json,
      )["2026-12-23"] as Record<string, string>;
      expect(day2BucketAfterUndo[stretchNext.id]).toBeUndefined();
      expect(day2BucketAfterUndo[readNext.id]).toBeDefined();

      // 2. ⇧⌘Z redoes ticking Stretch: puts BOTH items back at their exact places!
      const redone = core.redoLatestUserAction();
      expect(redone?.status).toBe("redone");
      expect(core.getItem(stretch.id)?.completedAt).not.toBeNull();
      expect(core.getItem(stretchNext.id)).toMatchObject({
        statusId: todo.id,
        completedAt: null,
        position: "a0",
      });
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
        "Read 20 pages",
      ]);

      // 3. Out-of-order batch undo of Read 20 pages succeeds cleanly without disturbing Stretch!
      core.undoBatch("tick-read");
      expect(core.getItem(readNext.id)).toBeNull();
      expect(core.getItem(read.id)).toMatchObject({
        statusId: todo.id,
        completedAt: null,
        position: "a2",
      });
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
      ]);
      core.redoBatch("tick-read");
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
        "Read 20 pages",
      ]);

      // 4. History single-event undoChange on Updated "Stretch" brings along Stretch2 + Today order, and redoes cleanly!
      const stretchUpdateEv = core
        .listEvents({ limit: 50 })
        .find((e) => e.action === "item.updated" && e.entityId === stretch.id && !e.isUndone);
      if (!stretchUpdateEv) throw new Error("Expected Stretch update event");
      const { event: histUndone } = core.undoChange(stretchUpdateEv.id);
      expect(core.getItem(stretchNext.id)).toBeNull();
      expect(core.getItem(stretch.id)).toMatchObject({ completedAt: null, position: "a0" });
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Read 20 pages",
      ]);
      core.undoChange(histUndone.id);
      expect(core.getItem(stretchNext.id)).toMatchObject({ completedAt: null, position: "a0" });
      expect(core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
        "Read 20 pages",
      ]);

      // 5. Agent in per_space mode completing a Space repeating item can undo its own batch cleanly
      core.setModuleConfig("agents", { globalMode: "per_space" });
      core.setModuleConfig("agents", { spaceId: space.id, enabled: true });
      const agentOpts = {
        actor: { type: "agent", id: "claude-code" } as const,
        batchId: "agent-tick-stretch2",
      };
      today = "2026-12-23";
      core.updateItem(stretchNext.id, { statusId: done.id }, agentOpts);
      expect(core.getTodaySummary("2026-12-24").scheduledItems.map((i) => i.title)).toEqual([
        "Stretch",
      ]);
      core.undoBatch("agent-tick-stretch2", { actor: agentOpts.actor });
      expect(core.getItem(stretchNext.id)).toMatchObject({ completedAt: null, position: "a0" });
      expect(core.getTodaySummary("2026-12-24").scheduledItems).toEqual([]);
    });
  });

  describe("Richer repeat rules, ends, breaks, core validation, and compatibility (#100)", () => {
    it("spawns the exact calendar dates for weekdays, monthly ordinals, last day, yearly, ends, and breaks", () => {
      const richRules: RepeatRule[] = [
        { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["mon", "thu"] },
        { frequency: "weekly", interval: 2, from: "scheduled", weekdays: ["mon", "thu"] },
        { frequency: "weekly", interval: 2, from: "scheduled", weekdays: ["mon", "sun"] },
        {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          monthWeekday: { week: 1, weekday: "tue" },
        },
        {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          monthWeekday: { week: -1, weekday: "fri" },
        },
        { frequency: "monthly", interval: 1, from: "scheduled", monthLastDay: true },
        {
          frequency: "weekly",
          interval: 1,
          from: "scheduled",
          weekdays: ["tue"],
          breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
          until: "2027-04-20",
        },
        { frequency: "weekly", interval: 1, from: "scheduled", weekdays: ["mon", "thu"], count: 5 },
      ];

      for (const rule of richRules) {
        today = START;
        const first = core.createItem({
          title: "Rich repeat",
          type: "task",
          scheduledFor: "2026-12-23", // Wednesday (mid-week)
          repeatRule: rule,
        });
        const expected = comingDates(first, { from: START, to: END, todayKey: START });
        const actual: string[] = [];
        let cur: Item | undefined = first;
        while (cur) {
          if (cur.scheduledFor && cur.scheduledFor > today) today = cur.scheduledFor;
          core.updateItem(cur.id, { completedAt: new Date(`${today}T10:00:00`).toISOString() });
          const open = core.listItems({ repeating: true, includeCompleted: false });
          expect(open.length).toBeLessThanOrEqual(1);
          const next = open[0];
          if (!next?.scheduledFor || next.scheduledFor > END) break;
          actual.push(next.scheduledFor);
          cur = next;
        }
        expect(actual).toEqual(expected);
        for (const { id } of core.listItems({ repeating: true })) core.deleteItem(id);
      }
    });

    it("stops cleanly on count and until, signals lastOccurrence, preserves count on skip, and supports Undo", () => {
      today = "2027-01-04";
      const first = core.createItem({
        title: "Physio session",
        type: "task",
        scheduledFor: "2027-01-04",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", count: 3 },
      });

      // Complete #1 (count 3 -> spawns #2 with count 2)
      const eff1 = createItemUpdateEffects();
      core.updateItem(
        first.id,
        { completedAt: new Date("2027-01-04T10:00:00").toISOString() },
        { itemEffects: eff1 },
      );
      expect(eff1.lastOccurrence).toBeUndefined();
      expect(eff1.nextOccurrence?.scheduledFor).toBe("2027-01-11");
      const second = eff1.nextOccurrence ? core.getItem(eff1.nextOccurrence.id) : null;
      if (!second) throw new Error("Expected second occurrence");
      expect(second.repeatRule?.count).toBe(2);

      // Skip #2 -> moves to Jan 18 and does NOT consume a count!
      today = "2027-01-11";
      const skipped = core.skipRecurringOccurrence(second.id);
      expect(skipped.scheduledFor).toBe("2027-01-18");
      expect(skipped.repeatRule?.count).toBe(2);

      // Complete #2 -> spawns #3 with count 1
      today = "2027-01-18";
      const eff2 = createItemUpdateEffects();
      core.updateItem(
        skipped.id,
        { completedAt: new Date("2027-01-18T10:00:00").toISOString() },
        { itemEffects: eff2 },
      );
      const third = eff2.nextOccurrence ? core.getItem(eff2.nextOccurrence.id) : null;
      if (!third) throw new Error("Expected third occurrence");
      expect(third.repeatRule?.count).toBe(1);

      // Skipping the final occurrence still works (count stays 1)
      today = "2027-01-25";
      const skippedLast = core.skipRecurringOccurrence(third.id);
      expect(skippedLast.scheduledFor).toBe("2027-02-01");
      expect(skippedLast.repeatRule?.count).toBe(1);

      // Completing the final occurrence spawns nothing and marks lastOccurrence: true
      today = "2027-02-01";
      const eff3 = createItemUpdateEffects();
      core.updateItem(
        skippedLast.id,
        { completedAt: new Date("2027-02-01T10:00:00").toISOString() },
        { batchId: "done-last", itemEffects: eff3 },
      );
      expect(eff3.nextOccurrence).toBeUndefined();
      expect(eff3.lastOccurrence).toBe(true);
      expect(core.listItems({ repeating: true, includeCompleted: false })).toEqual([]);

      // Undo reopens the final occurrence with count: 1 intact
      core.undoBatch("done-last");
      const reopened = core.getItem(skippedLast.id);
      if (!reopened) throw new Error("Expected reopened item");
      expect(reopened.completedAt).toBeNull();
      expect(reopened.repeatRule?.count).toBe(1);

      // End date reached: skip is refused and complete ends with lastOccurrence: true
      today = "2027-01-10";
      const medicine = core.createItem({
        title: "Take medicine",
        type: "task",
        scheduledFor: "2027-01-10",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled", until: "2027-01-10" },
      });
      expect(() => core.skipRecurringOccurrence(medicine.id)).toThrow(B4WorkError);
      const medEff = createItemUpdateEffects();
      core.updateItem(
        medicine.id,
        { completedAt: new Date("2027-01-10T10:00:00").toISOString() },
        { itemEffects: medEff },
      );
      expect(medEff.lastOccurrence).toBe(true);
      expect(medEff.nextOccurrence).toBeUndefined();
    });

    it("rejects invalid repeat rules directly in core and preserves day for unknown future frequencies", () => {
      expect(() =>
        core.createItem({
          title: "Bad repeat",
          scheduledFor: START,
          repeatRule: {
            frequency: "weekly",
            interval: 1,
            from: "completion",
            weekdays: ["mon", "thu"],
          },
        }),
      ).toThrow(/can't be counted from the day an item is done/);

      const item = core.createItem({ title: "Plain item", scheduledFor: START });
      expect(() =>
        core.updateItem(item.id, {
          repeatRule: {
            frequency: "monthly",
            interval: 1,
            from: "completion",
            monthWeekday: { week: 1, weekday: "tue" },
          },
        }),
      ).toThrow(/can't be counted from the day an item is done/);

      // Simulate a database written by a newer B4Work with an unknown frequency
      const futureItem = core.createItem({ title: "Future repeat", scheduledFor: "2027-01-10" });
      core.conn.db
        .prepare("UPDATE items SET repeat_rule_json = ? WHERE id = ?")
        .run(
          JSON.stringify({ frequency: "quarterly", interval: 1, from: "scheduled" }),
          futureItem.id,
        );
      today = "2027-01-10";
      const eff = createItemUpdateEffects();
      core.updateItem(
        futureItem.id,
        { completedAt: new Date("2027-01-10T10:00:00").toISOString() },
        { itemEffects: eff },
      );
      expect(eff.nextOccurrence?.scheduledFor).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("projects richer rules and respects breaks/ends in .ics export and round-trips JSON export/import", () => {
      today = "2027-03-01";
      core.setModuleConfig("calendar", { globalMode: "enabled" });
      const choir = core.createItem({
        title: "Choir practice",
        type: "task",
        scheduledFor: "2027-03-02",
        repeatRule: {
          frequency: "weekly",
          interval: 1,
          from: "scheduled",
          weekdays: ["tue", "thu"],
          until: "2027-03-20",
          breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
        },
      });
      const bookClub = core.createItem({
        title: "Book club",
        type: "task",
        scheduledFor: "2027-03-02",
        repeatRule: {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          monthWeekday: { week: 1, weekday: "tue" },
        },
      });

      const ics = core
        .exportCalendarIcs({ now: new Date("2027-03-01T10:00:00") })
        .replaceAll("\r\n ", "");
      expect(ics).toContain("DTSTART;VALUE=DATE:20270304"); // Thu Mar 4
      expect(ics).not.toContain(`b4work-item-${choir.id}-repeat-2027-03-09@local`); // In break!
      expect(ics).not.toContain(`b4work-item-${choir.id}-repeat-2027-03-11@local`); // In break!
      expect(ics).toContain(`b4work-item-${choir.id}-repeat-2027-03-16@local`); // After break
      expect(ics).toContain(`b4work-item-${choir.id}-repeat-2027-03-18@local`); // Before until
      expect(ics).not.toContain(`b4work-item-${choir.id}-repeat-2027-03-23@local`); // Past until
      expect(ics).toContain(`b4work-item-${bookClub.id}-repeat-2027-04-06@local`); // First Tue of Apr
      expect(ics).toContain(`b4work-item-${bookClub.id}-repeat-2027-05-04@local`); // First Tue of May

      // JSON export/import round-trips all richer repeat fields cleanly
      const exportedJson = JSON.stringify(buildWorkspaceJsonExport(core));
      const dest = new B4WorkCore(":memory:", { clock: () => new Date("2027-03-01T10:00:00") });
      try {
        const preview = previewWorkspaceImport(dest, {
          format: "b4work_json",
          content: exportedJson,
        });
        expect(preview.warnings).toEqual([]);
        commitWorkspaceImport(dest, { format: "b4work_json", content: exportedJson });
        const imported = dest.listItems({ includeCompleted: true });
        expect(imported.find((i) => i.title === "Choir practice")?.repeatRule).toEqual(
          choir.repeatRule,
        );
        expect(imported.find((i) => i.title === "Book club")?.repeatRule).toEqual(
          bookClub.repeatRule,
        );
      } finally {
        dest.close();
      }
    });

    it("preserves recurrenceAnchorDay when editing breaks, until, count, or interval on clamped monthly and Feb-29 yearly items, and clears it on semantic changes", () => {
      // A. Monthly Jan-31 -> Feb-28 clamped item (recurrenceAnchorDay: 31)
      today = "2027-01-31";
      const makeMonthlyClamped = (title: string): Item => {
        const jan = core.createItem({
          title,
          type: "task",
          scheduledFor: "2027-01-31",
          repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
        });
        const feb = completeOn(jan, "2027-01-31");
        expect(feb.scheduledFor).toBe("2027-02-28");
        expect(feb.meta.recurrenceAnchorDay).toBe(31);
        return feb;
      };

      // Adding breaks keeps anchor 31 and lands on Mar 31 after an early-March break
      const withBreaks = makeMonthlyClamped("Monthly breaks");
      const updatedBreaks = core.updateItem(withBreaks.id, {
        repeatRule: {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          breaks: [{ from: "2027-03-01", to: "2027-03-10" }],
        },
      });
      expect(updatedBreaks.meta.recurrenceAnchorDay).toBe(31);
      expect(completeOn(updatedBreaks, "2027-02-28").scheduledFor).toBe("2027-03-31");

      // Adding until keeps anchor 31
      const withUntil = makeMonthlyClamped("Monthly until");
      const updatedUntil = core.updateItem(withUntil.id, {
        repeatRule: {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          until: "2027-12-31",
        },
      });
      expect(updatedUntil.meta.recurrenceAnchorDay).toBe(31);
      expect(completeOn(updatedUntil, "2027-02-28").scheduledFor).toBe("2027-03-31");

      // Adding count keeps anchor 31
      const withCount = makeMonthlyClamped("Monthly count");
      const updatedCount = core.updateItem(withCount.id, {
        repeatRule: {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          count: 4,
        },
      });
      expect(updatedCount.meta.recurrenceAnchorDay).toBe(31);
      const nextCount = completeOn(updatedCount, "2027-02-28");
      expect(nextCount.scheduledFor).toBe("2027-03-31");
      expect(nextCount.repeatRule?.count).toBe(3);

      // Switching monthly -> yearly (even on Feb 28), monthWeekday, or clearing repeatRule discards anchor
      const toYearly = makeMonthlyClamped("Monthly to yearly");
      expect(
        core.updateItem(toYearly.id, {
          repeatRule: { frequency: "yearly", interval: 1, from: "scheduled" },
        }).meta.recurrenceAnchorDay,
      ).toBeUndefined();

      const toWeekday = makeMonthlyClamped("Monthly to weekday");
      expect(
        core.updateItem(toWeekday.id, {
          repeatRule: {
            frequency: "monthly",
            interval: 1,
            from: "scheduled",
            monthWeekday: { week: -1, weekday: "sun" },
          },
        }).meta.recurrenceAnchorDay,
      ).toBeUndefined();

      const cleared = makeMonthlyClamped("Clear repeat");
      expect(
        core.updateItem(cleared.id, { repeatRule: null }).meta.recurrenceAnchorDay,
      ).toBeUndefined();

      // B. Yearly Feb-29 -> Feb-28 clamped item (recurrenceAnchorDay: 29)
      today = "2024-02-29";
      const makeYearlyClamped = (title: string): Item => {
        const leap = core.createItem({
          title,
          type: "task",
          scheduledFor: "2024-02-29",
          repeatRule: { frequency: "yearly", interval: 1, from: "scheduled" },
        });
        const nonLeap = completeOn(leap, "2024-02-29");
        expect(nonLeap.scheduledFor).toBe("2025-02-28");
        expect(nonLeap.meta.recurrenceAnchorDay).toBe(29);
        return nonLeap;
      };

      const yearlyBreaks = makeYearlyClamped("Yearly breaks");
      expect(
        core.updateItem(yearlyBreaks.id, {
          repeatRule: {
            frequency: "yearly",
            interval: 1,
            from: "scheduled",
            breaks: [{ from: "2026-01-01", to: "2026-01-10" }],
          },
        }).meta.recurrenceAnchorDay,
      ).toBe(29);

      const yearlyUntil = makeYearlyClamped("Yearly until");
      expect(
        core.updateItem(yearlyUntil.id, {
          repeatRule: {
            frequency: "yearly",
            interval: 1,
            from: "scheduled",
            until: "2032-12-31",
          },
        }).meta.recurrenceAnchorDay,
      ).toBe(29);

      const yearlyCount = makeYearlyClamped("Yearly count");
      expect(
        core.updateItem(yearlyCount.id, {
          repeatRule: { frequency: "yearly", interval: 1, from: "scheduled", count: 5 },
        }).meta.recurrenceAnchorDay,
      ).toBe(29);

      // Changing yearly interval from 1 -> 3 keeps anchor 29 so 2025-02-28 advances directly to 2028-02-29
      const yearlyInterval = makeYearlyClamped("Yearly interval");
      const everyThreeYears = core.updateItem(yearlyInterval.id, {
        repeatRule: { frequency: "yearly", interval: 3, from: "scheduled" },
      });
      expect(everyThreeYears.meta.recurrenceAnchorDay).toBe(29);
      const nextLeap = completeOn(everyThreeYears, "2025-02-28");
      expect(nextLeap.scheduledFor).toBe("2028-02-29");
      expect(nextLeap.meta.recurrenceAnchorDay).toBeUndefined();

      // Switching yearly -> monthly on Feb 28 discards anchor 29
      const yearlyToMonthly = makeYearlyClamped("Yearly to monthly");
      expect(
        core.updateItem(yearlyToMonthly.id, {
          repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
        }).meta.recurrenceAnchorDay,
      ).toBeUndefined();
    });

    it("excludes canceled and done status groups in recurring restore conflict checks", () => {
      today = "2027-03-01";
      const { space, statuses } = core.createSpace({ name: "Ops", template: "project" });
      const todoStatus = statuses.find((s) => s.group === "todo");
      const canceledStatus = statuses.find((s) => s.group === "canceled");
      expect(todoStatus && canceledStatus).toBeTruthy();

      // Scenario 1: Restoring a trashed active occurrence succeeds when another occurrence in the series is canceled
      const root1 = core.createItem({
        spaceId: space.id,
        title: "Weekly standup",
        scheduledFor: "2027-03-01",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const occ1 = completeOn(root1, "2027-03-01");
      expect(occ1.scheduledFor).toBe("2027-03-08");
      core.deleteItem(occ1.id);

      // A later occurrence in the same series was created and then canceled (completedAt stays null)
      const canceledLater = core.createItem({
        spaceId: space.id,
        title: "Weekly standup",
        statusId: canceledStatus?.id,
        scheduledFor: "2027-03-15",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
        meta: { recurrenceSeriesId: root1.id, spawnedFromItemId: "round-other" },
      });
      expect(canceledLater.completedAt).toBeNull();

      // Must restore cleanly instead of failing with 409 CONFLICT
      core.restoreFromTrash({ entityType: "item", id: occ1.id });
      expect(core.getItem(occ1.id)?.deletedAt).toBeNull();

      // Scenario 2: Restoring a trashed canceled occurrence succeeds when an active occurrence exists in the series
      const root2 = core.createItem({
        spaceId: space.id,
        title: "Weekly review",
        scheduledFor: "2027-03-01",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const occ2 = completeOn(root2, "2027-03-01");
      core.updateItem(occ2.id, { statusId: canceledStatus?.id });
      core.deleteItem(occ2.id);

      // An active open occurrence now exists in the same series for a later date
      const liveLater = core.createItem({
        spaceId: space.id,
        title: "Weekly review",
        statusId: todoStatus?.id,
        scheduledFor: "2027-03-15",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
        meta: { recurrenceSeriesId: root2.id, spawnedFromItemId: "round-other-2" },
      });
      expect(liveLater.completedAt).toBeNull();

      // Restoring the trashed canceled occurrence must succeed (it has no live repeat)
      core.restoreFromTrash({ entityType: "item", id: occ2.id });
      expect(core.getItem(occ2.id)?.deletedAt).toBeNull();
      expect(core.getItem(occ2.id)?.statusId).toBe(canceledStatus?.id);

      // Scenario 3: Restoring a trashed ACTIVE occurrence still fails with 409 CONFLICT when another LIVE OPEN occurrence exists
      const root3 = core.createItem({
        spaceId: space.id,
        title: "Weekly sync",
        scheduledFor: "2027-03-01",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const occ3 = completeOn(root3, "2027-03-01");
      core.deleteItem(occ3.id);

      core.createItem({
        spaceId: space.id,
        title: "Weekly sync",
        statusId: todoStatus?.id,
        scheduledFor: "2027-03-15",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
        meta: { recurrenceSeriesId: root3.id, spawnedFromItemId: "round-other-3" },
      });

      expect(() => core.restoreFromTrash({ entityType: "item", id: occ3.id })).toThrow(
        /Cannot restore "Weekly sync"/,
      );
    });
  });
});
