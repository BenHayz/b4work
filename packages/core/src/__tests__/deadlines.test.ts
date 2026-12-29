import type { CreateItemInput, Item } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import type { MutationOptions } from "../context.ts";
import { isPutOff, putsDeadlineOff } from "../deadlines.ts";

const AGENT: MutationOptions = { actor: { type: "agent", id: "claude-code" } };

describe("deadlines on Today", () => {
  let today: string;
  let core: B4WorkCore;

  beforeEach(() => {
    today = "2026-12-22";
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${today}T10:00:00`) });
  });

  afterEach(() => core.close());

  function dueItem(title: string, dueKey: string, more: Partial<CreateItemInput> = {}): Item {
    return core.createItem({ title, dueAt: `${dueKey}T23:59:59.000Z`, type: "task", ...more });
  }

  const dueTitles = () => (core.getTodaySummary().dueItems ?? []).map((item) => item.title);
  const badge = () => core.getBootstrap().counts.todayAttention;

  it("counts a deadline in the badge once it is due", () => {
    const { space, statuses } = core.createSpace({ name: "Requests", template: "project" });
    const canceled = statuses.find((s) => s.group === "canceled");
    dueItem("Overdue in a Space", "2026-12-15", { spaceId: space.id });
    dueItem("Due today", today);
    expect(badge()).toBe(2);

    dueItem("Due tomorrow", "2026-12-23");
    dueItem("Canceled", "2026-12-15", { spaceId: space.id, statusId: canceled?.id });
    core.updateItem(dueItem("Finished", "2026-12-15").id, {
      completedAt: `${today}T09:00:00.000Z`,
    });
    expect(badge()).toBe(2);

    // Already counted for another reason, so not counted twice
    dueItem("Scheduled and due today", today, { scheduledFor: today });
    dueItem("Overdue and waiting on me", "2026-12-15", { waitingOn: "me" });
    expect(badge()).toBe(4);
  });

  it("takes a snoozed item off Today until the day it was moved to", () => {
    const { space } = core.createSpace({ name: "Requests", template: "project" });
    const item = dueItem("Send request", "2026-12-15", { spaceId: space.id });
    expect(dueTitles()).toEqual(["Send request"]);

    core.updateItem(item.id, { scheduledFor: "2026-12-28" });
    expect(dueTitles()).toEqual([]);
    expect(badge()).toBe(0);

    today = "2026-12-28";
    expect(core.getTodaySummary().scheduledItems.map((i) => i.title)).toEqual(["Send request"]);
    expect(badge()).toBe(1);
  });

  it("takes an item sent to Later off Today, and Undo brings it back", () => {
    const { space } = core.createSpace({ name: "Requests", template: "project" });
    const personal = dueItem("Pay the plumber", "2026-12-15");
    const inSpace = dueItem("Send request", "2026-12-16", { spaceId: space.id });
    const withOther = dueItem("Await reply", "2026-12-17", {
      spaceId: space.id,
      waitingOn: "other",
    });
    expect(badge()).toBe(3);

    const parked = [personal, inSpace, withOther].map((item) =>
      core.rolloverItem({ id: item.id, action: "later" }),
    );
    expect(parked.map((item) => item.waitingOn)).toEqual(["date", "date", "other"]);
    expect(dueTitles()).toEqual([]);
    expect(badge()).toBe(0);
    expect(core.getTodaySummary().laterCount).toBe(2);

    today = "2026-12-29";
    expect(dueTitles()).toEqual([]);

    core.undoLatestUserAction();
    expect(dueTitles()).toEqual(["Await reply"]);
  });

  it("brings a deadline put off before its due day back on that day", () => {
    const later = dueItem("File taxes", "2026-12-23");
    const snoozed = dueItem("Order gifts", "2026-12-23");
    expect(dueTitles()).toEqual(["File taxes", "Order gifts"]);
    core.rolloverItem({ id: later.id, action: "later" });
    core.updateItem(snoozed.id, { scheduledFor: "2026-12-28" });
    expect(dueTitles()).toEqual([]);

    today = "2026-12-23";
    expect(dueTitles()).toEqual(["File taxes", "Order gifts"]);
    core.rolloverItem({ id: later.id, action: "later" });
    core.updateItem(snoozed.id, { scheduledFor: "2026-12-28" });
    expect(dueTitles()).toEqual([]);

    today = "2026-12-24";
    expect(dueTitles()).toEqual([]);
  });

  it("still shows a deadline the user parked or planned around before it came close", () => {
    const parked = dueItem("Renew passport", "2027-01-20");
    const planned = dueItem("Book flights", "2027-01-20");
    core.rolloverItem({ id: parked.id, action: "later" });
    core.updateItem(planned.id, { scheduledFor: "2027-01-25" });
    expect(core.getItem(planned.id)?.meta).toEqual({});
    // Put off just before it was due, then given more time
    const moved = dueItem("File taxes", "2026-12-23");
    core.rolloverItem({ id: moved.id, action: "later" });
    core.updateItem(moved.id, { dueAt: "2027-01-19T23:59:59.000Z" });

    today = "2027-01-18";
    expect(dueTitles()).toEqual(["File taxes", "Renew passport", "Book flights"]);
  });

  it("keeps a deadline on Today when an agent moves the item", () => {
    const later = dueItem("Send request", "2026-12-15");
    const snoozed = dueItem("Await reply", "2026-12-16");
    core.rolloverItem({ id: later.id, action: "later" }, AGENT);
    core.updateItem(snoozed.id, { scheduledFor: "2026-12-28" }, AGENT);
    expect(dueTitles()).toEqual(["Send request", "Await reply"]);
    expect(badge()).toBe(2);
  });

  it("clears stale putOffOn when dueAt is pulled earlier so the deadline reappears on Today", () => {
    const snoozed = dueItem("Submit permit", "2026-12-24");
    const parked = dueItem("Send contract", "2026-12-23");
    core.updateItem(snoozed.id, { scheduledFor: "2026-12-28" });
    core.rolloverItem({ id: parked.id, action: "later" });
    expect(core.getItem(snoozed.id)?.meta.putOffOn).toBe(today);
    expect(core.getItem(parked.id)?.meta.putOffOn).toBe(today);
    expect(dueTitles()).toEqual([]);

    // Pulling dueAt earlier to today or overdue clears meta.putOffOn and brings both back to Today
    const dueToday = core.updateItem(snoozed.id, { dueAt: `${today}T23:59:59.000Z` });
    const overdue = core.updateItem(parked.id, { dueAt: "2026-12-20T23:59:59.000Z" });
    expect(dueToday.meta.putOffOn).toBeUndefined();
    expect(overdue.meta.putOffOn).toBeUndefined();
    expect(dueTitles()).toEqual(["Send contract", "Submit permit"]);
    expect(badge()).toBe(2);

    // Changing dueAt AND explicitly snoozing in the same human patch still puts the new deadline off
    const resnoozed = core.updateItem(snoozed.id, {
      dueAt: "2026-12-21T23:59:59.000Z",
      scheduledFor: "2026-12-29",
    });
    expect(resnoozed.meta.putOffOn).toBe(today);
    expect(dueTitles()).toEqual(["Send contract"]);
  });

  it("clears putOffOn when bringing a due-today item back from Later so a later agent reschedule cannot hide it", () => {
    const item = dueItem("File quarterly return", today);
    core.rolloverItem({ id: item.id, action: "later" });
    expect(core.getItem(item.id)?.meta.putOffOn).toBe(today);
    expect(dueTitles()).toEqual([]);

    // Bringing it back from Later (unscheduled with waitingOn: null) clears putOffOn
    const back = core.updateItem(item.id, { waitingOn: null });
    expect(back.meta.putOffOn).toBeUndefined();
    expect(dueTitles()).toEqual(["File quarterly return"]);

    // A subsequent agent reschedule MUST NOT hide the deadline
    core.updateItem(item.id, { scheduledFor: "2026-12-28" }, AGENT);
    expect(core.getItem(item.id)?.meta.putOffOn).toBeUndefined();
    expect(dueTitles()).toEqual(["File quarterly return"]);
    expect(badge()).toBe(1);

    // Same when put off again and brought back by scheduling for today (including with a clock time)
    core.rolloverItem({ id: item.id, action: "later" });
    expect(dueTitles()).toEqual([]);
    const plannedToday = core.updateItem(item.id, { scheduledFor: `${today}T14:30` });
    expect(plannedToday.meta.putOffOn).toBeUndefined();

    core.rolloverItem({ id: item.id, action: "later" }, AGENT);
    expect(core.getItem(item.id)?.meta.putOffOn).toBeUndefined();
    expect(dueTitles()).toEqual(["File quarterly return"]);
    expect(badge()).toBe(1);
  });

  it("does not stamp putOffOn when scheduling a due-today or overdue item for today with a clock time", () => {
    const dueToday = dueItem("Call dentist", today);
    const overdue = dueItem("Pay water bill", "2026-12-20");

    expect(
      putsDeadlineOff({ scheduledFor: `${today}T14:30` }, `${today}T23:59:59.000Z`, today, {}),
    ).toBe(false);
    expect(
      putsDeadlineOff({ scheduledFor: "2026-12-23T09:00" }, `${today}T23:59:59.000Z`, today, {}),
    ).toBe(true);
    expect(
      isPutOff(
        {
          dueAt: `${today}T23:59:59.000Z`,
          scheduledFor: `${today}T14:30`,
          waitingOn: null,
          meta: { putOffOn: today },
        },
        today,
      ),
    ).toBe(false);

    const timedToday = core.updateItem(dueToday.id, { scheduledFor: `${today}T14:30` });
    const timedOverdue = core.updateItem(overdue.id, { scheduledFor: `${today}T09:15` });
    expect(timedToday.meta.putOffOn).toBeUndefined();
    expect(timedOverdue.meta.putOffOn).toBeUndefined();
    expect(timedToday.scheduledFor).toBe(today);
    expect(timedOverdue.scheduledFor).toBe(today);
    expect(
      core
        .getTodaySummary()
        .scheduledItems.map((i) => i.title)
        .sort(),
    ).toEqual(["Call dentist", "Pay water bill"]);
    expect(badge()).toBe(2);

    // Because putOffOn was never falsely stamped, a later agent reschedule still keeps both due items visible on Today
    core.updateItem(dueToday.id, { scheduledFor: "2026-12-28" }, AGENT);
    core.updateItem(overdue.id, { scheduledFor: "2026-12-28" }, AGENT);
    expect(dueTitles()).toEqual(["Pay water bill", "Call dentist"]);
    expect(badge()).toBe(2);
  });
});
