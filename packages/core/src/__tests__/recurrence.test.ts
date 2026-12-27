import type { Item, RepeatRule } from "@b4work/contracts";
import { comingDates, nextOccurrenceForItem } from "@b4work/contracts/recurrence";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";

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

  it("clears stored recurrenceAnchorDay when repeat settings or dates change via update, bulk update, or proposals", () => {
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

    // 1. Changing interval forgets anchor day
    const intervalItem = makeClampedFeb28("Change interval");
    const everyTwo = core.updateItem(intervalItem.id, {
      repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
    });
    expect(everyTwo.meta.recurrenceAnchorDay).toBeUndefined();
    expect(completeOn(everyTwo, "2027-02-28").scheduledFor).toBe("2027-04-28");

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

    // 4. Approving an items.update proposal that changes repeatRule clears anchor day
    const proposalItem = makeClampedFeb28("Proposal repeat change");
    const commands = new CommandRegistry(core);
    const proposal = core.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "Switch to every 2 months",
      payload: {
        id: proposalItem.id,
        repeatRule: { frequency: "monthly", interval: 2, from: "scheduled" },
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
});
