import { describe, expect, it } from "vitest";
import { mondayOf } from "../date.ts";
import {
  describeHabitWeek,
  describeHowOften,
  habitTargetForWeek,
  normalizeHabitTargetHistory,
  recordHabitTargetChange,
} from "../habits.ts";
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

describe("weekly goal history", () => {
  it("normalizes, snaps to Monday, sorts, deduplicates, and coalesces", () => {
    expect(normalizeHabitTargetHistory([], 3)).toEqual([]);
    expect(normalizeHabitTargetHistory([{ fromWeek: null, targetPerWeek: 3 }], 3)).toEqual([]);
    expect(
      normalizeHabitTargetHistory(
        [
          { fromWeek: "2026-12-23", targetPerWeek: 4 },
          { fromWeek: null, targetPerWeek: 3 },
          { fromWeek: "2026-12-28", targetPerWeek: 4 },
        ],
        4,
      ),
    ).toEqual([
      { fromWeek: null, targetPerWeek: 3 },
      { fromWeek: "2026-12-21", targetPerWeek: 4 },
    ]);
    // Coalesces back to empty when latest matches baseline
    expect(
      normalizeHabitTargetHistory(
        [
          { fromWeek: null, targetPerWeek: 3 },
          { fromWeek: "2026-12-21", targetPerWeek: 4 },
        ],
        3,
      ),
    ).toEqual([]);
  });

  it("records changes per effective week and coalesces same-week edits cleanly", () => {
    // No prior weeks: brand-new habit edited right away stays clean
    expect(recordHabitTargetChange(3, [], 4, "2026-12-23", false)).toEqual([]);

    // First change with prior weeks preserves baseline 3/wk for all earlier weeks
    const raised = recordHabitTargetChange(3, [], 4, "2026-12-23", true);
    expect(raised).toEqual([
      { fromWeek: null, targetPerWeek: 3 },
      { fromWeek: "2026-12-21", targetPerWeek: 4 },
    ]);

    // Another change in the same week replaces that week's entry rather than stacking
    const raisedAgain = recordHabitTargetChange(4, raised, 5, "2026-12-25", true);
    expect(raisedAgain).toEqual([
      { fromWeek: null, targetPerWeek: 3 },
      { fromWeek: "2026-12-21", targetPerWeek: 5 },
    ]);

    // Changing back to prior value in the same week coalesces back to empty
    expect(recordHabitTargetChange(5, raisedAgain, 3, "2026-12-27", true)).toEqual([]);

    // Changing back in a LATER week keeps the middle week's goal intact
    const nextWeekBack = recordHabitTargetChange(4, raised, 3, "2026-12-30", true);
    expect(nextWeekBack).toEqual([
      { fromWeek: null, targetPerWeek: 3 },
      { fromWeek: "2026-12-21", targetPerWeek: 4 },
      { fromWeek: "2026-12-28", targetPerWeek: 3 },
    ]);

    const habit = { targetPerWeek: 3, targetHistory: nextWeekBack };
    expect(habitTargetForWeek(habit, "2026-10-19")).toBe(3);
    expect(habitTargetForWeek(habit, "2026-12-20")).toBe(3);
    expect(habitTargetForWeek(habit, "2026-12-21")).toBe(4);
    expect(habitTargetForWeek(habit, "2026-12-27")).toBe(4);
    expect(habitTargetForWeek(habit, "2026-12-28")).toBe(3);
    expect(habitTargetForWeek(habit, "2027-01-15")).toBe(3);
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
