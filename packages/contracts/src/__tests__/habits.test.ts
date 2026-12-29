import { describe, expect, it } from "vitest";
import { mondayOf } from "../date.ts";
import {
  describeHabitAmounts,
  describeHabitBreak,
  describeHabitWeek,
  describeHowOften,
  effectiveHabitBreaks,
  endHabitBreak,
  findActiveBreak,
  formatHabitAmount,
  formatHabitDailyProgress,
  habitActiveDaysInWeek,
  habitEffectiveWeekGoal,
  habitTargetForWeek,
  normalizeHabitBreaks,
  normalizeHabitTargetHistory,
  recordHabitTargetChange,
  startHabitBreak,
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

  it("includes break status, fair weekly goal, and weekly amounts", () => {
    expect(
      describeHabitWeek({
        habit: { targetPerWeek: 5, dailyTarget: 30, unit: "push-ups" } as Habit,
        completedThisWeek: 3,
        targetThisWeek: 3,
        daysToSpare: null,
        weeksInARow: 4,
        totalThisWeek: 97,
        totalLastWeek: 80,
      }),
    ).toEqual([
      "3 of 3 days this week",
      "97 push-ups this week, 80 the week before",
      "4 weeks in a row",
    ]);

    expect(
      describeHabitWeek({
        habit: { targetPerWeek: 5 } as Habit,
        completedThisWeek: 0,
        targetThisWeek: 0,
        onBreak: true,
        activeBreak: { from: "2026-12-21", to: "2027-01-03" },
        daysToSpare: null,
        weeksInARow: 9,
      }),
    ).toEqual(["On break until Sun, Jan 3, 2027", "9 weeks in a row"]);
  });
});

describe("habit breaks, first-week fairness, and numeric formatting (#97, #126)", () => {
  it("normalizes, merges adjacent/overlapping breaks, starts, and ends breaks cleanly", () => {
    expect(
      normalizeHabitBreaks([
        { from: "2026-12-28", to: "2027-01-03" },
        { from: "2026-12-21", to: "2026-12-27" },
        { from: "2026-12-10", to: "2026-12-05" }, // invalid inverted range dropped
      ]),
    ).toEqual([{ from: "2026-12-21", to: "2027-01-03" }]);

    const started = startHabitBreak([], "2026-12-23", null);
    expect(started).toEqual([{ from: "2026-12-23", to: null }]);
    expect(findActiveBreak(started, "2026-12-22")).toBeNull();
    expect(findActiveBreak(started, "2026-12-23")).toEqual({ from: "2026-12-23", to: null });

    // Ending on Dec 28 closes the break on Dec 27 (preserving past break days)
    expect(endHabitBreak(started, "2026-12-28")).toEqual([
      { from: "2026-12-23", to: "2026-12-27" },
    ]);
    // Ending on the same day it started removes it altogether
    expect(endHabitBreak(started, "2026-12-23")).toEqual([]);

    // Archiving adds an implicit open break starting on the archive date
    expect(
      effectiveHabitBreaks({ archivedAt: "2026-12-24T12:00:00.000Z", breaks: [] }, "2026-12-24"),
    ).toEqual([{ from: "2026-12-24", to: null }]);
    expect(describeHabitBreak({ from: "2026-12-21", to: null })).toBe("On break");
    expect(describeHabitBreak({ from: "2026-12-21", to: "2026-12-27" })).toBe(
      "On break until Sun, Dec 27",
    );
    expect(describeHabitBreak({ from: "2026-12-21", to: "2027-01-03" })).toBe(
      "On break until Sun, Jan 3, 2027",
    );
  });

  it("updates, shortens, and bounds an active break from `from` onward while preserving earlier start dates", () => {
    // Bound an open-ended break starting earlier
    expect(startHabitBreak([{ from: "2026-12-20", to: null }], "2026-12-22", "2026-12-27")).toEqual(
      [{ from: "2026-12-20", to: "2026-12-27" }],
    );

    // Shorten a longer bounded break starting earlier
    expect(
      startHabitBreak([{ from: "2026-12-20", to: "2027-01-10" }], "2026-12-22", "2026-12-27"),
    ).toEqual([{ from: "2026-12-20", to: "2026-12-27" }]);

    // Shorten a break that started today down to a single day
    expect(
      startHabitBreak([{ from: "2026-12-22", to: "2027-01-10" }], "2026-12-22", "2026-12-22"),
    ).toEqual([{ from: "2026-12-22", to: "2026-12-22" }]);

    // Extend a bounded break and convert a bounded break to open-ended
    expect(
      startHabitBreak([{ from: "2026-12-20", to: "2026-12-25" }], "2026-12-22", "2026-12-30"),
    ).toEqual([{ from: "2026-12-20", to: "2026-12-30" }]);
    expect(startHabitBreak([{ from: "2026-12-20", to: "2026-12-25" }], "2026-12-22", null)).toEqual(
      [{ from: "2026-12-20", to: null }],
    );

    // Preserve past disjoint breaks and later non-overlapping breaks while folding overlapping future breaks
    expect(
      startHabitBreak(
        [
          { from: "2026-12-01", to: "2026-12-05" },
          { from: "2026-12-20", to: "2026-12-23" },
          { from: "2026-12-25", to: "2027-01-03" },
          { from: "2027-01-15", to: "2027-01-20" },
        ],
        "2026-12-22",
        "2026-12-27",
      ),
    ).toEqual([
      { from: "2026-12-01", to: "2026-12-05" },
      { from: "2026-12-20", to: "2026-12-27" },
      { from: "2027-01-15", to: "2027-01-20" },
    ]);
  });

  it("computes fair partial-week goals for mid-week starts and breaks", () => {
    // Habit started on Thursday (4 active days Thu–Sun) with 5/wk -> round(20/7) = 3
    expect(habitActiveDaysInWeek("2026-12-21", "2026-12-24", [])).toBe(4);
    expect(habitEffectiveWeekGoal(5, 4)).toEqual({ goal: 3, isNeutral: false });

    // Break starting Wednesday (2 active days Mon–Tue) with 5/wk -> round(10/7) = 1
    expect(
      habitActiveDaysInWeek("2026-12-21", "2026-10-01", [{ from: "2026-12-23", to: "2026-12-27" }]),
    ).toBe(2);
    expect(habitEffectiveWeekGoal(5, 2)).toEqual({ goal: 1, isNeutral: false });

    // Full-break week (0 active days) -> neutral
    expect(habitEffectiveWeekGoal(5, 0)).toEqual({ goal: 0, isNeutral: true });

    // 1 active day with 2/wk -> rounds to 0, stays neutral while 1+ day still counts
    expect(habitEffectiveWeekGoal(2, 1)).toEqual({ goal: 1, isNeutral: true });
  });

  it("formats numeric amounts and weekly comparisons cleanly", () => {
    expect(formatHabitAmount(30, "push-ups")).toBe("30 push-ups");
    expect(formatHabitAmount(1.5, "km")).toBe("1.5 km");
    expect(formatHabitAmount(20, "")).toBe("20");
    expect(formatHabitDailyProgress(10, 30, "push-ups")).toBe("10 of 30 push-ups");
    expect(describeHabitAmounts(97, 80, "push-ups")).toBe(
      "97 push-ups this week, 80 the week before",
    );
    expect(describeHabitAmounts(40, 0, "pages")).toBe("40 pages this week");
    expect(describeHabitAmounts(0, 0, "pages")).toBeNull();
  });
});
