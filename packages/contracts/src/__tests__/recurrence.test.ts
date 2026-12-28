import { describe, expect, it } from "vitest";
import { RepeatRuleSchema } from "../index.ts";
import {
  comingDates,
  computeNextOccurrenceDate,
  effectiveMonthlyAnchorDay,
  formatRepeatRuleDescription,
  formatRepeatRuleLabel,
  nextOccurrenceForItem,
  type RepeatRuleLike,
  rememberedMonthlyAnchorDay,
  validateRepeatRule,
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

describe("Richer repeat rules (#100)", () => {
  it("handles specific weekdays starting mid-week, every 2 weeks, and Monday-first Sun+Mon", () => {
    // Started mid-week on Wednesday 2027-01-06 for Mon & Thu
    const midWeek = itemOn("2027-01-06", {
      frequency: "weekly",
      interval: 1,
      weekdays: ["mon", "thu"],
    });
    expect(
      comingDates(midWeek, { from: "2027-01-01", to: "2027-01-20", todayKey: "2027-01-06" }),
    ).toEqual(["2027-01-07", "2027-01-11", "2027-01-14", "2027-01-18"]);

    // Every 2 weeks on Mon and Thu starting mid-week (Wed Jan 6 -> Thu Jan 7 -> Mon Jan 18 -> Thu Jan 21)
    const biweeklyMid = itemOn("2027-01-06", {
      frequency: "weekly",
      interval: 2,
      weekdays: ["mon", "thu"],
    });
    expect(
      comingDates(biweeklyMid, { from: "2027-01-01", to: "2027-02-05", todayKey: "2027-01-06" }),
    ).toEqual(["2027-01-07", "2027-01-18", "2027-01-21", "2027-02-01", "2027-02-04"]);

    // Monday-first weeks: every 2 weeks on Sun and Mon is Monday and the Sunday 6 days later
    const sunAndMon = itemOn("2027-01-04", {
      frequency: "weekly",
      interval: 2,
      weekdays: ["sun", "mon"],
    });
    expect(
      comingDates(sunAndMon, { from: "2027-01-04", to: "2027-02-07", todayKey: "2027-01-04" }),
    ).toEqual(["2027-01-10", "2027-01-18", "2027-01-24", "2027-02-01", "2027-02-07"]);

    // Overdue by a full year still preserves exact 2-week phase
    const overdueBiweekly = itemOn("2026-01-05", {
      frequency: "weekly",
      interval: 2,
      weekdays: ["mon", "thu"],
    });
    expect(nextOccurrenceForItem(overdueBiweekly, "2027-01-19", "complete")).toEqual({
      dateKey: "2027-01-21",
      recurrenceAnchorDay: undefined,
    });
    // Completed on an off-week jumps cleanly to Monday of the next active week
    expect(nextOccurrenceForItem(overdueBiweekly, "2027-01-12", "complete")).toEqual({
      dateKey: "2027-01-18",
      recurrenceAnchorDay: undefined,
    });
  });

  it("stays exact across summer-time / DST change weekends", () => {
    // US spring-forward (2027-03-14) and EU spring-forward (2027-03-28), plus fall-back (2027-10-31 / 2027-11-07)
    const monThu = itemOn("2027-03-11", {
      frequency: "weekly",
      interval: 1,
      weekdays: ["mon", "thu"],
    });
    expect(
      comingDates(monThu, { from: "2027-03-11", to: "2027-04-02", todayKey: "2027-03-11" }),
    ).toEqual(["2027-03-15", "2027-03-18", "2027-03-22", "2027-03-25", "2027-03-29", "2027-04-01"]);

    const autumnSun = itemOn("2027-10-24", {
      frequency: "weekly",
      interval: 1,
      weekdays: ["sun"],
    });
    expect(
      comingDates(autumnSun, { from: "2027-10-24", to: "2027-11-15", todayKey: "2027-10-24" }),
    ).toEqual(["2027-10-31", "2027-11-07", "2027-11-14"]);
  });

  it("handles monthly ordinal weekdays, last day of month, and yearly (including February & leap day)", () => {
    // First Tuesday of the month (Book club)
    const firstTue = itemOn("2027-01-05", {
      frequency: "monthly",
      interval: 1,
      monthWeekday: { week: 1, weekday: "tue" },
    });
    expect(
      comingDates(firstTue, { from: "2027-01-05", to: "2027-05-10", todayKey: "2027-01-05" }),
    ).toEqual(["2027-02-02", "2027-03-02", "2027-04-06", "2027-05-04"]);

    // Last Friday of the month across Feb 28 (2027) and Feb 29 (2028)
    const lastFri = itemOn("2027-01-29", {
      frequency: "monthly",
      interval: 1,
      monthWeekday: { week: -1, weekday: "fri" },
    });
    expect(
      comingDates(lastFri, { from: "2027-01-29", to: "2027-04-30", todayKey: "2027-01-29" }),
    ).toEqual(["2027-02-26", "2027-03-26", "2027-04-30"]);
    expect(
      nextOccurrenceForItem(
        itemOn("2028-01-28", {
          frequency: "monthly",
          interval: 1,
          monthWeekday: { week: -1, weekday: "fri" },
        }),
        "2028-01-28",
        "complete",
      ).dateKey,
    ).toBe("2028-02-25");

    // Last day of the month started on Feb 28 advances to Mar 31, Apr 30, ..., Feb 29 (2028)
    const lastDay = itemOn("2027-02-28", {
      frequency: "monthly",
      interval: 1,
      monthLastDay: true,
    });
    expect(
      comingDates(lastDay, { from: "2027-02-28", to: "2027-05-31", todayKey: "2027-02-28" }),
    ).toEqual(["2027-03-31", "2027-04-30", "2027-05-31"]);
    expect(
      nextOccurrenceForItem(
        itemOn("2028-01-31", { frequency: "monthly", interval: 1, monthLastDay: true }),
        "2028-01-31",
        "complete",
      ).dateKey,
    ).toBe("2028-02-29");

    // Yearly on Feb 29 clamps to Feb 28 on non-leap years and returns to Feb 29 in 2032
    const leapBirthday = itemOn("2028-02-29", { frequency: "yearly", interval: 1 });
    expect(
      comingDates(leapBirthday, { from: "2028-02-29", to: "2032-03-01", todayKey: "2028-02-29" }),
    ).toEqual(["2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]);
    expect(nextOccurrenceForItem(leapBirthday, "2028-02-29", "complete")).toEqual({
      dateKey: "2029-02-28",
      recurrenceAnchorDay: 29,
    });
  });

  it("enforces until, count (skip does not consume count), and breaks without losing cadence phase", () => {
    // End date stops comingDates, complete, and skip cleanly
    const medicine = itemOn("2027-01-08", {
      frequency: "daily",
      interval: 1,
      until: "2027-01-10",
    });
    expect(
      comingDates(medicine, { from: "2027-01-01", to: "2027-01-31", todayKey: "2027-01-08" }),
    ).toEqual(["2027-01-09", "2027-01-10"]);
    const onLastDay = itemOn("2027-01-10", {
      frequency: "daily",
      interval: 1,
      until: "2027-01-10",
    });
    expect(nextOccurrenceForItem(onLastDay, "2027-01-10", "complete")).toEqual({
      dateKey: null,
      recurrenceAnchorDay: undefined,
      ended: true,
    });
    expect(nextOccurrenceForItem(onLastDay, "2027-01-10", "skip")).toEqual({
      dateKey: null,
      recurrenceAnchorDay: undefined,
      ended: true,
    });

    // Count: open item counts as 1; later calendar window does NOT leak extra dates; skip keeps count
    const physio = itemOn("2027-01-04", { frequency: "weekly", interval: 1, count: 3 });
    expect(
      comingDates(physio, { from: "2027-01-01", to: "2027-03-01", todayKey: "2027-01-04" }),
    ).toEqual(["2027-01-11", "2027-01-18"]);
    // Looking at February only -> series already ended in January!
    expect(
      comingDates(physio, { from: "2027-02-01", to: "2027-02-28", todayKey: "2027-01-04" }),
    ).toEqual([]);
    expect(nextOccurrenceForItem(physio, "2027-01-04", "complete")).toEqual({
      dateKey: "2027-01-11",
      recurrenceAnchorDay: undefined,
      nextCount: 2,
    });
    expect(nextOccurrenceForItem(physio, "2027-01-04", "skip")).toEqual({
      dateKey: "2027-01-11",
      recurrenceAnchorDay: undefined,
    });
    // Last occurrence (count: 1) ends on complete, but can still be skipped to a later date
    const lastPhysio = itemOn("2027-01-18", { frequency: "weekly", interval: 1, count: 1 });
    expect(nextOccurrenceForItem(lastPhysio, "2027-01-18", "complete")).toEqual({
      dateKey: null,
      recurrenceAnchorDay: undefined,
      ended: true,
    });
    expect(nextOccurrenceForItem(lastPhysio, "2027-01-18", "skip")).toEqual({
      dateKey: "2027-01-25",
      recurrenceAnchorDay: undefined,
    });

    // Break skips dates inside the holiday while preserving count and biweekly phase
    const choir = itemOn("2027-03-02", {
      frequency: "weekly",
      interval: 1,
      weekdays: ["tue"],
      count: 4,
      breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
    });
    expect(
      comingDates(choir, { from: "2027-03-01", to: "2027-04-30", todayKey: "2027-03-02" }),
    ).toEqual(["2027-03-16", "2027-03-23", "2027-03-30"]);
    expect(nextOccurrenceForItem(choir, "2027-03-02", "skip").dateKey).toBe("2027-03-16");

    // Break covering a whole active week of an every-2-weeks rule preserves 2-week phase
    const biweeklyBreak = itemOn("2027-01-04", {
      frequency: "weekly",
      interval: 2,
      weekdays: ["mon", "thu"],
      breaks: [{ from: "2027-01-18", to: "2027-01-24" }],
    });
    expect(
      comingDates(biweeklyBreak, { from: "2027-01-04", to: "2027-02-06", todayKey: "2027-01-04" }),
    ).toEqual(["2027-01-07", "2027-02-01", "2027-02-04"]);
  });

  it("rejects impossible repeat combinations and normalizes valid rules", () => {
    expect(
      validateRepeatRule({
        frequency: "weekly",
        interval: 1,
        from: "completion",
        weekdays: ["mon", "thu"],
      }),
    ).toEqual({
      ok: false,
      error:
        "Specific days of the week can't be counted from the day an item is done. Count them from the planned day instead.",
    });

    expect(
      RepeatRuleSchema.safeParse({
        frequency: "weekly",
        interval: 1,
        from: "completion",
        weekdays: ["mon"],
      }).success,
    ).toBe(false);

    expect(
      validateRepeatRule({
        frequency: "monthly",
        interval: 1,
        from: "completion",
        monthWeekday: { week: 1, weekday: "tue" },
      }).ok,
    ).toBe(false);

    expect(
      validateRepeatRule({
        frequency: "monthly",
        interval: 1,
        from: "completion",
        monthLastDay: true,
      }).ok,
    ).toBe(false);

    expect(
      validateRepeatRule({
        frequency: "daily",
        interval: 1,
        from: "scheduled",
        weekdays: ["mon"],
      }).ok,
    ).toBe(false);

    expect(
      validateRepeatRule({
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
        monthWeekday: { week: 1, weekday: "tue" },
        monthLastDay: true,
      }).ok,
    ).toBe(false);

    expect(
      validateRepeatRule({
        frequency: "weekly",
        interval: 1,
        from: "scheduled",
        breaks: [{ from: "2027-03-14", to: "2027-03-08" }],
      }).ok,
    ).toBe(false);

    // Normalizes weekday order (Monday-first) and deduplicates
    const parsed = RepeatRuleSchema.parse({
      frequency: "weekly",
      weekdays: ["thu", "mon", "thu"],
    });
    expect(parsed).toEqual({
      frequency: "weekly",
      interval: 1,
      from: "scheduled",
      weekdays: ["mon", "thu"],
    });
  });

  it("never loses the day on an unknown future frequency and formats rules cleanly in words", () => {
    const unknownRule = {
      frequency: "quarterly",
      interval: 1,
      from: "scheduled",
    } as unknown as RepeatRuleLike;
    const nextDate = computeNextOccurrenceDate(unknownRule, "2027-01-10");
    expect(nextDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(nextDate > "2027-01-10").toBe(true);
    expect(comingDates(itemOn("2027-01-10", unknownRule), until("2027-06-01"))).toEqual([]);
    expect(formatRepeatRuleLabel(unknownRule)).toBe("Quarterly");

    expect(
      formatRepeatRuleLabel(
        {
          frequency: "weekly",
          interval: 1,
          weekdays: ["mon", "thu"],
          until: "2027-01-10",
        },
        { refYear: 2026 },
      ),
    ).toBe("Every Mon and Thu, until Jan 10, 2027");
    expect(
      formatRepeatRuleLabel({
        frequency: "weekly",
        interval: 2,
        weekdays: ["mon", "thu"],
      }),
    ).toBe("Every 2 weeks on Mon and Thu");
    expect(
      formatRepeatRuleDescription(
        {
          frequency: "monthly",
          interval: 1,
          from: "scheduled",
          monthWeekday: { week: 1, weekday: "tue" },
          breaks: [{ from: "2027-03-08", to: "2027-03-14" }],
        },
        { refYear: 2027 },
      ),
    ).toBe("Monthly on the first Tuesday, not Mar 8–14");
    expect(formatRepeatRuleLabel({ frequency: "monthly", interval: 1, monthLastDay: true })).toBe(
      "Monthly on the last day",
    );
    expect(formatRepeatRuleLabel({ frequency: "yearly", interval: 1 })).toBe("Yearly");
  });
});
