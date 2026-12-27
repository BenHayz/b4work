import { describe, expect, it } from "vitest";
import {
  type RepeatRuleLike,
  comingDates,
  effectiveMonthlyAnchorDay,
  nextOccurrenceForItem,
  rememberedMonthlyAnchorDay,
} from "../recurrence.ts";

const TODAY = "2026-12-22";

function itemOn(day: string | null, rule: Partial<RepeatRuleLike>, more: object = {}) {
  return {
    scheduledFor: day,
    dueAt: null,
    meta: {},
    repeatRule: { frequency: "weekly", interval: 1, from: "scheduled", ...rule } as RepeatRuleLike,
    ...more,
  };
}

const until = (to: string, from = "2026-12-01") => ({ from, to, todayKey: TODAY });

describe("The days on which an item comes back", () => {
  it("come after the day that it is on now", () => {
    expect(comingDates(itemOn("2026-12-24", {}), until("2027-01-10"))).toEqual([
      "2026-12-31",
      "2027-01-07",
    ]);
    const everyOtherWeekday = itemOn("2026-12-24", { frequency: "weekdays", interval: 2 });
    expect(comingDates(everyOtherWeekday, until("2027-01-03"))).toEqual([
      "2026-12-28",
      "2026-12-30",
      "2027-01-01",
    ]);
  });

  it("are the same for a later time", () => {
    const onThe31st = itemOn("2027-01-31", { frequency: "monthly" });
    const days = ["2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"];
    expect(comingDates(onThe31st, until("2027-05-31"))).toEqual(days);
    expect(comingDates(onThe31st, until("2027-05-31", "2027-04-01"))).toEqual(days.slice(2));
    // It was planned for a shorter month, and still belongs to the 31st
    const inFebruary = itemOn("2027-02-28", { frequency: "monthly" });
    const meta = { recurrenceAnchorDay: 31 };
    expect(comingDates({ ...inFebruary, meta }, until("2027-04-30"))).toEqual(days.slice(1, 3));
    // Every 2 months on the 31st keeps the 31st across consecutive 30-day months (Sep, Nov -> Jan)
    const everyTwoMonths = itemOn("2027-07-31", { frequency: "monthly", interval: 2 });
    expect(comingDates(everyTwoMonths, until("2028-02-01"))).toEqual([
      "2027-09-30",
      "2027-11-30",
      "2028-01-31",
    ]);
  });

  it("ignore stale remembered anchor days when the item is not on a shorter month's last day", () => {
    const movedTo15th = itemOn(
      "2027-02-15",
      { frequency: "monthly" },
      { meta: { recurrenceAnchorDay: 1 } },
    );
    expect(comingDates(movedTo15th, until("2027-05-31"))).toEqual([
      "2027-03-15",
      "2027-04-15",
      "2027-05-15",
    ]);

    const movedAwayFrom31st = itemOn(
      "2027-02-15",
      { frequency: "monthly" },
      { meta: { recurrenceAnchorDay: 31 } },
    );
    expect(comingDates(movedAwayFrom31st, until("2027-04-30"))).toEqual([
      "2027-03-15",
      "2027-04-15",
    ]);

    const smallerAnchorOnFeb28 = itemOn(
      "2027-02-28",
      { frequency: "monthly" },
      { meta: { recurrenceAnchorDay: 1 } },
    );
    expect(comingDates(smallerAnchorOnFeb28, until("2027-04-30"))).toEqual([
      "2027-03-28",
      "2027-04-28",
    ]);
  });

  it("start after today for one that is late", () => {
    expect(comingDates(itemOn("2026-12-01", {}), until("2027-01-10"))).toEqual([
      "2026-12-29",
      "2027-01-05",
    ]);
  });

  it("go by the due date of an item without a day", () => {
    const rent = itemOn(null, { frequency: "monthly" }, { dueAt: "2027-01-01T23:59:59.000Z" });
    expect(comingDates(rent, until("2027-03-15"))).toEqual(["2027-02-01", "2027-03-01"]);
  });

  it("are not known when they depend on the day it gets done", () => {
    expect(comingDates(itemOn("2026-12-24", { from: "completion" }), until("2027-01-10"))).toEqual(
      [],
    );
    expect(comingDates(itemOn(null, {}), until("2027-01-10"))).toEqual([]);
    expect(comingDates(itemOn(TODAY, {}, { repeatRule: null }), until("2027-01-10"))).toEqual([]);
  });
});

describe("Monthly anchor day helpers", () => {
  const monthlyScheduled: RepeatRuleLike = { frequency: "monthly", interval: 1, from: "scheduled" };
  const monthlyCompletion: RepeatRuleLike = {
    frequency: "monthly",
    interval: 1,
    from: "completion",
  };
  const weeklyScheduled: RepeatRuleLike = { frequency: "weekly", interval: 1, from: "scheduled" };

  it("only applies a remembered anchor day on the last day of a shorter month", () => {
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 31)).toBe(31);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 30)).toBe(30);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 29)).toBe(29);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2028-02-29", 31)).toBe(31);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-04-30", 31)).toBe(31);

    // Not the last day of the month, or remembered day is smaller/equal -> current planned day wins
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-15", 1)).toBe(15);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-15", 31)).toBe(15);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 1)).toBe(28);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 28)).toBe(28);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-03-30", 31)).toBe(30);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2028-02-28", 31)).toBe(28); // 2028 is leap year

    // Invalid anchor values fall back to planned day
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 0)).toBe(28);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 32)).toBe(28);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 29.5)).toBe(28);
    expect(effectiveMonthlyAnchorDay(monthlyScheduled, "2027-02-28", null)).toBe(28);

    // Non-monthly and completion-based rules never have a monthly anchor day
    expect(effectiveMonthlyAnchorDay(monthlyCompletion, "2027-02-28", 31)).toBeUndefined();
    expect(effectiveMonthlyAnchorDay(weeklyScheduled, "2027-02-28", 31)).toBeUndefined();
  });

  it("only remembers an anchor day when a shorter month clamped it", () => {
    expect(rememberedMonthlyAnchorDay(monthlyScheduled, "2027-02-28", 31)).toBe(31);
    expect(rememberedMonthlyAnchorDay(monthlyScheduled, "2027-04-30", 31)).toBe(31);
    expect(rememberedMonthlyAnchorDay(monthlyScheduled, "2027-03-31", 31)).toBeUndefined();
    expect(rememberedMonthlyAnchorDay(monthlyScheduled, "2027-03-15", 15)).toBeUndefined();
    expect(rememberedMonthlyAnchorDay(monthlyCompletion, "2027-02-28", 31)).toBeUndefined();
    expect(rememberedMonthlyAnchorDay(weeklyScheduled, "2027-02-28", 31)).toBeUndefined();
  });

  it("computes consistent next occurrence dates for both completion and skip", () => {
    // Stale anchor on moved scheduled item -> self-heals to 15th
    const staleMoved = itemOn(
      "2027-02-15",
      { frequency: "monthly", from: "scheduled" },
      { meta: { recurrenceAnchorDay: 1 } },
    );
    expect(nextOccurrenceForItem(staleMoved, "2027-02-15", "complete")).toEqual({
      dateKey: "2027-03-15",
      recurrenceAnchorDay: undefined,
    });
    expect(nextOccurrenceForItem(staleMoved, "2027-02-15", "skip")).toEqual({
      dateKey: "2027-03-15",
      recurrenceAnchorDay: undefined,
    });

    // Completion-based monthly item ignores stale anchor and counts from completion date
    const completionStale = itemOn(
      "2027-02-10",
      { frequency: "monthly", from: "completion" },
      { meta: { recurrenceAnchorDay: 10 } },
    );
    expect(nextOccurrenceForItem(completionStale, "2027-02-27", "complete")).toEqual({
      dateKey: "2027-03-27",
      recurrenceAnchorDay: undefined,
    });
    expect(nextOccurrenceForItem(completionStale, "2027-02-27", "skip")).toEqual({
      dateKey: "2027-03-27",
      recurrenceAnchorDay: undefined,
    });

    // 31st preserves anchor across Feb 28 -> Mar 31 -> Apr 30 -> May 31
    const jan31 = itemOn("2027-01-31", { frequency: "monthly", from: "scheduled" });
    expect(nextOccurrenceForItem(jan31, "2027-01-31", "complete")).toEqual({
      dateKey: "2027-02-28",
      recurrenceAnchorDay: 31,
    });
    const feb28 = itemOn(
      "2027-02-28",
      { frequency: "monthly", from: "scheduled" },
      { meta: { recurrenceAnchorDay: 31 } },
    );
    expect(nextOccurrenceForItem(feb28, "2027-02-28", "complete")).toEqual({
      dateKey: "2027-03-31",
      recurrenceAnchorDay: undefined,
    });
  });
});
