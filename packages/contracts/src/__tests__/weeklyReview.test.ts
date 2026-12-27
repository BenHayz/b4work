import { describe, expect, it } from "vitest";
import { daysOfWeek, weeklyPageTitle, weekToReview } from "../weeklyReview.ts";

describe("the week of a review", () => {
  it("is from Monday to Sunday, also over New Year", () => {
    expect(daysOfWeek("this", "2026-12-21")).toEqual({ from: "2026-12-21", to: "2026-12-27" });
    expect(daysOfWeek("this", "2026-12-27")).toEqual({ from: "2026-12-21", to: "2026-12-27" });
    expect(daysOfWeek("last", "2027-01-05")).toEqual({ from: "2026-12-28", to: "2027-01-03" });
  });

  it("is the last one until Wednesday", () => {
    const days = ["21", "22", "23", "24", "25", "26", "27"];
    expect(days.map((day) => weekToReview(`2026-12-${day}`))).toEqual([
      ...Array(3).fill("last"),
      ...Array(4).fill("this"),
    ]);
  });

  it("gives its page a title that people can type", () => {
    expect(weeklyPageTitle("2026-12-21")).toBe("Weekly review · Dec 21 – 27, 2026");
    expect(weeklyPageTitle("2026-11-30")).toBe("Weekly review · Nov 30 – Dec 6, 2026");
    expect(weeklyPageTitle("2026-12-28")).toBe("Weekly review · Dec 28, 2026 – Jan 3, 2027");
  });
});
