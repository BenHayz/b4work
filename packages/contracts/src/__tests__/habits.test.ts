import { describe, expect, it } from "vitest";
import { mondayOf } from "../date.ts";
import { describeHabitWeek, describeHowOften } from "../habits.ts";
import type { Habit } from "../index.ts";

describe("weeks", () => {
  it("begin on Monday", () => {
    expect(mondayOf("2026-12-21")).toBe("2026-12-21");
    expect(mondayOf("2026-12-22")).toBe("2026-12-21");
    expect(mondayOf("2026-12-27")).toBe("2026-12-21");
    expect(mondayOf("2027-01-01")).toBe("2026-12-28");
  });
});

describe("how often a habit is meant", () => {
  it("is said in days a week", () => {
    expect([7, 5, 1].map(describeHowOften)).toEqual(["Every day", "5 days a week", "1 day a week"]);
  });
});

describe("the week of a habit", () => {
  const week = (goal: number, done: number, daysToSpare: number | null = null, weeksInARow = 0) =>
    describeHabitWeek({
      habit: { targetPerWeek: goal } as Habit,
      completedThisWeek: done,
      daysToSpare,
      weeksInARow,
    });

  it("is told by what was done of what was meant", () => {
    expect(week(5, 3)).toEqual(["3 of 5 days this week"]);
    expect(week(1, 0)).toEqual(["0 of 1 day this week"]);
    expect(week(3, 5)).toEqual(["5 days this week"]); // Not "5 of 3"
  });

  it("only mentions days to spare and weeks in a row when there are some", () => {
    expect(week(5, 3, 1, 4)).toEqual([
      "3 of 5 days this week",
      "1 day to spare",
      "4 weeks in a row",
    ]);
    expect(week(5, 3, 2, 1)).toEqual(["3 of 5 days this week", "2 days to spare"]);
    expect(week(5, 3, 0, 0)).toEqual(["3 of 5 days this week"]);
  });
});
