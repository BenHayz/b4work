import { describe, expect, it } from "vitest";
import { type RepeatRuleLike, comingDates } from "../recurrence.ts";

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
