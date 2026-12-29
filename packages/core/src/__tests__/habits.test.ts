import { HabitDailyTargetSchema, isValidOrderKey, shiftDateKey } from "@b4work/contracts";
import { roundHabitValue } from "@b4work/contracts/habits";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import type { CoreContext } from "../context.ts";
import { B4WorkError } from "../errors.ts";
import { applyHabitFieldMap, describeWeeks } from "../habits.ts";
import { commitWorkspaceImport } from "../importer.ts";

const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";
const SUNDAY = "2026-12-27";

describe("Habits", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const make = (targetPerWeek: number, daysDone: string[] = []) => {
    const habit = core.createHabit({ title: "Walk", targetPerWeek });
    for (const dateKey of daysDone) {
      core.logHabit({ habitId: habit.id, dateKey, completed: true });
    }
    return habit;
  };
  const progress = (dateKey: string) => {
    const [entry] = core.listHabits({ dateKey });
    if (!entry) throw new Error("There is no habit");
    return entry;
  };

  it("count the days of this week, from Monday to Sunday", () => {
    make(5, ["2026-12-19", "2026-12-20", MONDAY, TUESDAY]);

    expect(progress("2026-12-20")).toMatchObject({ completedThisWeek: 2, completedToday: true });
    expect(progress(MONDAY)).toMatchObject({ completedThisWeek: 1, completedToday: true });
    expect(progress(SUNDAY)).toMatchObject({ completedThisWeek: 2, completedToday: false });
    // Not what was done later than the day that is asked for
    expect(progress(MONDAY).totalCompletions).toBe(3);
    expect(progress(SUNDAY).totalCompletions).toBe(4);
  });

  it("say how many days can go by without them this week", () => {
    make(3, [TUESDAY]);
    // Two more are needed, on five or fewer days
    expect(progress(TUESDAY).daysToSpare).toBe(3);
    expect(progress("2026-12-25").daysToSpare).toBe(1);
    expect(progress("2026-12-26").daysToSpare).toBe(0);
    // Out of reach
    expect(progress(SUNDAY).daysToSpare).toBeNull();

    const { habit } = progress(TUESDAY);
    core.logHabit({ habitId: habit.id, dateKey: "2026-12-23", completed: true });
    core.logHabit({ habitId: habit.id, dateKey: "2026-12-24", completed: true });
    // The goal is met
    expect(progress("2026-12-24").daysToSpare).toBeNull();
  });

  it("count the weeks in a row that met the goal", () => {
    make(2, [
      // Two weeks, then one without it
      ...["2026-11-02", "2026-11-03", "2026-11-09", "2026-11-15"],
      // Three weeks
      ...["2026-11-23", "2026-11-24", "2026-11-30", "2026-12-06", "2026-12-07", "2026-12-08"],
      // Only one day
      "2026-12-14",
    ]);
    expect(progress("2026-12-13")).toMatchObject({ weeksInARow: 3, mostWeeksInARow: 3 });
    // The week that is not over yet doesn't end the row
    expect(progress("2026-12-14")).toMatchObject({ weeksInARow: 3, mostWeeksInARow: 3 });
    expect(progress(MONDAY)).toMatchObject({ weeksInARow: 0, mostWeeksInARow: 3 });
    expect(progress("2026-11-10")).toMatchObject({ weeksInARow: 1, mostWeeksInARow: 1 });
  });

  it("count this week as soon as it meets the goal, also around New Year", () => {
    make(2, ["2026-12-28", "2027-01-03", "2027-01-04", "2027-01-05"]);
    expect(progress("2026-12-31")).toMatchObject({ completedThisWeek: 1, weeksInARow: 0 });
    expect(progress("2027-01-03")).toMatchObject({ completedThisWeek: 2, weeksInARow: 1 });
    expect(progress("2027-01-04")).toMatchObject({ completedThisWeek: 1, weeksInARow: 1 });
    expect(progress("2027-01-05")).toMatchObject({ completedThisWeek: 2, weeksInARow: 2 });
  });

  it("show the last two weeks, with the notes", () => {
    const habit = make(7, [MONDAY]);
    core.logHabit({ habitId: habit.id, dateKey: MONDAY, completed: true, note: "Along the river" });
    core.logHabit({ habitId: habit.id, dateKey: "2026-12-09", completed: false, note: "Ill" });

    const { recentDays } = progress(TUESDAY);
    expect(recentDays).toHaveLength(14);
    expect(recentDays[0]).toEqual({ dateKey: "2026-12-09", completed: false, note: "Ill" });
    expect(recentDays.slice(-2)).toEqual([
      { dateKey: MONDAY, completed: true, note: "Along the river" },
      { dateKey: TUESDAY, completed: false },
    ]);
  });

  it("have a longer history", () => {
    const habit = make(3, ["2026-10-01", "2026-12-01", TUESDAY]);
    const history = core.getHabitHistory(habit.id, { days: 84, dateKey: TUESDAY });
    expect(history).toHaveLength(84);
    expect(history[0]?.dateKey).toBe("2026-09-30");
    expect(history.filter((day) => day.completed).map((day) => day.dateKey)).toEqual([
      "2026-10-01",
      "2026-12-01",
      TUESDAY,
    ]);
    expect(() => core.getHabitHistory(habit.id, { dateKey: "2026-02-31" })).toThrow();
    expect(() => core.getHabitHistory("missing")).toThrow("Habit not found");
  });

  it("can be undone and redone, day by day", () => {
    const habit = make(5);
    const today = () => progress(TUESDAY).recentDays.at(-1);
    core.logHabit({ habitId: habit.id, dateKey: TUESDAY, completed: true, note: "Sunny" });
    core.logHabit({ habitId: habit.id, dateKey: TUESDAY, completed: true, note: "Rainy" });

    const lastChange = () => core.listEvents({ limit: 1 })[0]?.id ?? "";
    core.undoEvent(lastChange());
    expect(today()?.note).toBe("Sunny");
    core.undoEvent(lastChange());
    expect(today()?.note).toBe("Rainy");
  });

  it("say in the history what happened", () => {
    const { id } = make(5);
    core.logHabit({ habitId: id, dateKey: TUESDAY, completed: true });
    core.logHabit({ habitId: id, dateKey: TUESDAY, completed: true, note: "Rainy" });
    core.logHabit({ habitId: id, dateKey: MONDAY, completed: false, note: "Ill" });
    core.logHabit({ habitId: id, dateKey: TUESDAY, completed: false });
    // Nothing new
    core.logHabit({ habitId: id, dateKey: TUESDAY, completed: false });
    core.updateHabit(id, { title: "Long walk" });
    core.updateHabit(id, { archivedAt: core.nowIso() });
    core.updateHabit(id, { archivedAt: null });
    core.deleteHabit(id);
    expect(core.listEvents({ limit: 9 }).map((event) => event.summary)).toEqual([
      'Deleted habit "Long walk"',
      'Restored habit "Long walk"',
      'Archived habit "Long walk"',
      'Updated habit "Long walk"',
      'Unchecked "Walk"',
      'Changed the note of "Walk" for Mon, Dec 21',
      'Changed the note of "Walk"',
      'Checked off "Walk"',
      'Created habit "Walk"',
    ]);
  });

  it("leave the list when they are archived or deleted, and can come back", () => {
    const walk = make(5, [TUESDAY]);
    const read = core.createHabit({ title: "Read" });
    const titles = (options = {}) => core.listHabits(options).map(({ habit }) => habit.title);

    core.updateHabit(read.id, { archivedAt: core.nowIso() });
    expect(titles()).toEqual(["Walk"]);
    expect(titles({ archivedOnly: true })).toEqual(["Read"]);
    expect(titles({ includeArchived: true })).toEqual(["Walk", "Read"]);
    expect(() => core.logHabit({ habitId: read.id, dateKey: TUESDAY, completed: true })).toThrow(
      "is archived",
    );
    core.updateHabit(read.id, { archivedAt: null });
    expect(titles()).toEqual(["Walk", "Read"]);

    core.deleteHabit(walk.id, { batchId: "delete-walk" });
    expect(titles()).toEqual(["Read"]);
    core.undoBatch("delete-walk");
    expect(progress(TUESDAY)).toMatchObject({ habit: { title: "Walk" }, totalCompletions: 1 });
  });

  it("only show in the Spaces that use them, when they are on in some Spaces", () => {
    const health = core.createSpace({ name: "Health" }).space.id;
    const work = core.createSpace({ name: "Work" }).space.id;
    core.setModuleConfig("habits", { spaceId: health, enabled: true });
    core.setModuleConfig("habits", { spaceId: work, enabled: true });
    core.createHabit({ title: "Read" });
    const stretch = core.createHabit({ title: "Stretch", spaceId: health });
    core.createHabit({ title: "Plan the week", spaceId: work });
    expect(core.listHabits()).toHaveLength(3);
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.setModuleConfig("habits", { spaceId: work, enabled: false });

    expect(core.listHabits({ spaceId: health }).map(({ habit }) => habit.title)).toEqual([
      "Stretch",
    ]);
    expect(() => core.listHabits({ spaceId: work })).toThrow();
    expect(core.getHabitHistory(stretch.id)).toHaveLength(84);

    core.setModuleConfig("habits", { spaceId: health, enabled: false });
    expect(() => core.getHabitHistory(stretch.id)).toThrow();
  });

  it("returns logged days and notes for an explicit date range, and validates range bounds", () => {
    const read = core.createHabit({ title: "Read", targetPerWeek: 5 });
    core.logHabit({ habitId: read.id, dateKey: "2026-12-20", completed: true, note: "Before" });
    core.logHabit({ habitId: read.id, dateKey: "2026-12-24", completed: true, note: "Chapter 4" });
    core.logHabit({ habitId: read.id, dateKey: "2026-12-25", completed: true });
    core.logHabit({ habitId: read.id, dateKey: "2026-12-26", completed: false, note: "Rest day" });
    core.logHabit({ habitId: read.id, dateKey: "2026-12-28", completed: true, note: "After" });

    const [entry] = core.listHabits({
      dateKey: "2026-12-28",
      from: "2026-12-21",
      to: "2026-12-27",
    });
    expect(entry?.rangeDays).toEqual([
      { dateKey: "2026-12-24", completed: true, note: "Chapter 4" },
      { dateKey: "2026-12-25", completed: true },
      { dateKey: "2026-12-26", completed: false, note: "Rest day" },
    ]);

    // Defaults `to` to `dateKey` when omitted
    const [untilToday] = core.listHabits({ dateKey: "2026-12-28", from: "2026-12-25" });
    expect(untilToday?.rangeDays?.map((d) => d.dateKey)).toEqual([
      "2026-12-25",
      "2026-12-26",
      "2026-12-28",
    ]);

    // Validates malformed or impossible ranges even when no habits match
    expect(() => core.listHabits({ to: "2026-12-27" })).toThrow(/Give "from"/);
    expect(() => core.listHabits({ from: "2026-12-28", to: "2026-12-21" })).toThrow(
      /"from" must be on or before "to"/,
    );
    expect(() => core.listHabits({ from: "2025-01-01", to: "2026-12-27" })).toThrow(/371 days/);
    expect(() => core.listHabits({ from: "not-a-date" })).toThrow(/not a valid calendar date/);
  });

  describe("remembering past weekly goals when days per week changes (#39)", () => {
    it("keeps 8 weeks in a row when raising from 3/wk to 4/wk, and restores cleanly on Undo and Redo", () => {
      let now = new Date("2026-10-26T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const swim = timed.createHabit({ title: "Swim", targetPerWeek: 3 });
        // 8 weeks of Monday, Wednesday, Friday before week of 2026-12-21
        for (let w = 8; w >= 1; w -= 1) {
          const mon = shiftDateKey("2026-12-21", -7 * w);
          for (const offset of [0, 2, 4]) {
            timed.logHabit({
              habitId: swim.id,
              dateKey: shiftDateKey(mon, offset),
              completed: true,
            });
          }
        }
        // Twice this week (Mon Dec 21 & Wed Dec 23), viewing on Thu Dec 24
        now = new Date("2026-12-24T12:00:00");
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-21", completed: true });
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-23", completed: true });

        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          completedThisWeek: 2,
          daysToSpare: 3,
          weeksInARow: 8,
          mostWeeksInARow: 8,
          habit: { targetPerWeek: 3, targetHistory: [] },
        });

        // Raise to 4 days a week
        const updated = timed.updateHabit(swim.id, { targetPerWeek: 4 }, { batchId: "raise-swim" });
        expect(updated.targetPerWeek).toBe(4);
        expect(updated.targetHistory).toEqual([
          { fromWeek: null, targetPerWeek: 3 },
          { fromWeek: "2026-12-21", targetPerWeek: 4 },
        ]);

        // Keeps "8 weeks in a row" intact while counting this week against 4/wk
        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          completedThisWeek: 2,
          daysToSpare: 2,
          weeksInARow: 8,
          mostWeeksInARow: 8,
          habit: { targetPerWeek: 4 },
        });

        // History shows only "Days per week: 3 -> 4" (no raw targetHistory noise)
        const historyEntry = timed.listHistory({ limit: 1 })[0];
        expect(historyEntry?.changes).toEqual([
          { field: "targetPerWeek", label: "Days per week", before: "3", after: "4" },
        ]);

        // Completing two more days this week reaches 9 weeks in a row
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-25", completed: true });
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-26", completed: true });
        expect(timed.listHabits({ dateKey: "2026-12-26" })[0]).toMatchObject({
          completedThisWeek: 4,
          weeksInARow: 9,
          mostWeeksInARow: 9,
        });

        // Remove the two extra days, then Undo & Redo the goal change cleanly
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-25", completed: false });
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-26", completed: false });
        timed.undoBatch("raise-swim");
        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          completedThisWeek: 2,
          daysToSpare: 3,
          weeksInARow: 8,
          mostWeeksInARow: 8,
          habit: { targetPerWeek: 3, targetHistory: [] },
        });

        timed.redoBatch("raise-swim");
        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          completedThisWeek: 2,
          daysToSpare: 2,
          weeksInARow: 8,
          mostWeeksInARow: 8,
          habit: {
            targetPerWeek: 4,
            targetHistory: [
              { fromWeek: null, targetPerWeek: 3 },
              { fromWeek: "2026-12-21", targetPerWeek: 4 },
            ],
          },
        });
      } finally {
        timed.close();
      }
    });

    it("does not retroactively turn missed past weeks into met weeks when lowering the goal", () => {
      let now = new Date("2026-11-30T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const swim = timed.createHabit({ title: "Swim", targetPerWeek: 3 });
        // Week of Nov 30: 3 days (met)
        for (const d of ["2026-11-30", "2026-12-02", "2026-12-04"]) {
          timed.logHabit({ habitId: swim.id, dateKey: d, completed: true });
        }
        // Week of Dec 7: only 2 days (MISSED 3/wk!)
        for (const d of ["2026-12-07", "2026-12-09"]) {
          timed.logHabit({ habitId: swim.id, dateKey: d, completed: true });
        }
        // Week of Dec 14: 3 days (met -> streak is 1)
        for (const d of ["2026-12-14", "2026-12-16", "2026-12-18"]) {
          timed.logHabit({ habitId: swim.id, dateKey: d, completed: true });
        }
        // This week (Dec 21): 2 days done
        now = new Date("2026-12-24T12:00:00");
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-21", completed: true });
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-23", completed: true });

        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          weeksInARow: 1,
          mostWeeksInARow: 1,
        });

        // Lower goal from 3/wk to 2/wk in week of Dec 21
        timed.updateHabit(swim.id, { targetPerWeek: 2 });
        // Dec 7 stays MISSED (had goal 3/wk); Dec 14 (met 3/wk) + Dec 21 (met 2/wk) = 2 weeks in a row, NOT 4!
        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          completedThisWeek: 2,
          weeksInARow: 2,
          mostWeeksInARow: 2,
        });
      } finally {
        timed.close();
      }
    });

    it("updates cleanly across same-week edits, coalescing back, multi-week changes, and partial batch undo", () => {
      let now = new Date("2026-12-01T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const habit = timed.createHabit({ title: "Swim", targetPerWeek: 3 });

        // Week of Dec 21: change 3 -> 4, then 4 -> 5 on same week, then 5 -> 3 on same week
        now = new Date("2026-12-22T12:00:00");
        timed.updateHabit(habit.id, { targetPerWeek: 4 });
        expect(timed.getHabit(habit.id)?.targetHistory).toEqual([
          { fromWeek: null, targetPerWeek: 3 },
          { fromWeek: "2026-12-21", targetPerWeek: 4 },
        ]);

        now = new Date("2026-12-24T12:00:00");
        timed.updateHabit(habit.id, { targetPerWeek: 5 });
        expect(timed.getHabit(habit.id)?.targetHistory).toEqual([
          { fromWeek: null, targetPerWeek: 3 },
          { fromWeek: "2026-12-21", targetPerWeek: 5 },
        ]);

        now = new Date("2026-12-26T12:00:00");
        timed.updateHabit(habit.id, { targetPerWeek: 3 });
        expect(timed.getHabit(habit.id)?.targetHistory).toEqual([]);

        // Cmd+Z twice steps back cleanly through 5 -> 4 -> 3
        expect(timed.undoLatestUserAction()?.status).toBe("undone");
        expect(timed.getHabit(habit.id)).toMatchObject({
          targetPerWeek: 5,
          targetHistory: [
            { fromWeek: null, targetPerWeek: 3 },
            { fromWeek: "2026-12-21", targetPerWeek: 5 },
          ],
        });
        expect(timed.undoLatestUserAction()?.status).toBe("undone");
        expect(timed.getHabit(habit.id)).toMatchObject({
          targetPerWeek: 4,
          targetHistory: [
            { fromWeek: null, targetPerWeek: 3 },
            { fromWeek: "2026-12-21", targetPerWeek: 4 },
          ],
        });

        // Next week (Dec 28): change title + goal in one batch, then change goal again later
        now = new Date("2026-12-29T12:00:00");
        timed.updateHabit(
          habit.id,
          { title: "Lap swim", targetPerWeek: 5 },
          { batchId: "week2-edit" },
        );
        expect(timed.getHabit(habit.id)?.targetHistory).toEqual([
          { fromWeek: null, targetPerWeek: 3 },
          { fromWeek: "2026-12-21", targetPerWeek: 4 },
          { fromWeek: "2026-12-28", targetPerWeek: 5 },
        ]);

        // Later change in a third week changes goal to 6
        now = new Date("2027-01-05T12:00:00");
        timed.updateHabit(habit.id, { targetPerWeek: 6 });

        // Partial batch undo of week2-edit reverts title ("Swim") while keeping targetPerWeek & targetHistory coupled at 6!
        const partial = timed.undoBatch("week2-edit");
        expect(partial.undoneCount).toBe(1);
        expect(partial.skipped).toHaveLength(1);
        expect(partial.skipped[0]?.reason).toContain("Days per week");
        expect(timed.getHabit(habit.id)).toMatchObject({
          title: "Swim",
          targetPerWeek: 6,
          targetHistory: [
            { fromWeek: null, targetPerWeek: 3 },
            { fromWeek: "2026-12-21", targetPerWeek: 4 },
            { fromWeek: "2026-12-28", targetPerWeek: 5 },
            { fromWeek: "2027-01-04", targetPerWeek: 6 },
          ],
        });
      } finally {
        timed.close();
      }
    });
  });

  describe("breaks, first-week fairness, custom order, numeric targets, and all notes (#97, #126)", () => {
    it("preserves streaks across a two-week holiday and excludes break days from Metrics and Weekly review (#97)", () => {
      let now = new Date("2026-10-19T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const walk = timed.createHabit({ title: "Walk", targetPerWeek: 5 });
        // 9 full weeks (Oct 19 .. Dec 20) meeting 5/wk
        for (let w = 0; w < 9; w += 1) {
          const mon = shiftDateKey("2026-10-19", w * 7);
          for (const offset of [0, 1, 2, 3, 4]) {
            timed.logHabit({
              habitId: walk.id,
              dateKey: shiftDateKey(mon, offset),
              completed: true,
            });
          }
        }
        now = new Date("2026-12-21T10:00:00");
        expect(timed.listHabits({ dateKey: "2026-12-21" })[0]).toMatchObject({
          weeksInARow: 9,
          mostWeeksInARow: 9,
        });

        // Two-week holiday: Mon Dec 21 .. Sun Jan 3
        timed.setHabitsBreak({
          habitIds: [walk.id],
          action: "start",
          from: "2026-12-21",
          to: "2027-01-03",
        });

        // During holiday: onBreak is true, targetThisWeek is 0, streak stays 9, Metrics & Weekly review say 0 planned
        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          onBreak: true,
          activeBreak: { from: "2026-12-21", to: "2027-01-03" },
          targetThisWeek: 0,
          daysToSpare: null,
          weeksInARow: 9,
        });
        expect(timed.getMetricsSummary({ days: 7, dateKey: "2026-12-27" }).habits[0]).toMatchObject(
          { daysDone: 0, daysPlanned: 0 },
        );
        now = new Date("2026-12-28T10:00:00");
        const reviewLast = timed.getWeeklyReview({ week: "last" });
        expect(reviewLast.done.habits[0]).toMatchObject({ daysDone: 0, daysPlanned: 0 });
        expect(timed.writeWeeklyPage({ week: "last" }).page.contentMd).toContain(
          "- **Walk:** on break",
        );

        // Return for 3 full weeks (Jan 4 .. Jan 24): streak continues 9 -> 10 -> 11 -> 12
        for (let w = 0; w < 3; w += 1) {
          const mon = shiftDateKey("2027-01-04", w * 7);
          for (const offset of [0, 1, 2, 3, 4]) {
            timed.logHabit({
              habitId: walk.id,
              dateKey: shiftDateKey(mon, offset),
              completed: true,
            });
          }
        }
        now = new Date("2027-01-24T18:00:00");
        expect(timed.listHabits({ dateKey: "2027-01-24" })[0]).toMatchObject({
          onBreak: false,
          weeksInARow: 12,
          mostWeeksInARow: 12,
        });
      } finally {
        timed.close();
      }
    });

    it("reduces the partial week fairly when a holiday starts on Wednesday (#97)", () => {
      let now = new Date("2026-12-07T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const run = timed.createHabit({ title: "Run", targetPerWeek: 5 });
        // Two prior full weeks met (Dec 7 & Dec 14)
        for (const mon of ["2026-12-07", "2026-12-14"]) {
          for (const offset of [0, 1, 2, 3, 4]) {
            timed.logHabit({
              habitId: run.id,
              dateKey: shiftDateKey(mon, offset),
              completed: true,
            });
          }
        }
        // Week of Dec 21: done Monday Dec 21, then take a break starting Wednesday Dec 23 through Sun Jan 3
        now = new Date("2026-12-23T09:00:00");
        timed.logHabit({ habitId: run.id, dateKey: "2026-12-21", completed: true });
        timed.setHabitsBreak({
          habitIds: [run.id],
          action: "start",
          from: "2026-12-23",
          to: "2027-01-03",
        });

        // 2 active days (Mon–Tue) out of 7 -> round(5 * 2 / 7) = 1; 1 day done meets the partial week -> 3 weeks in a row!
        expect(timed.listHabits({ dateKey: "2026-12-23" })[0]).toMatchObject({
          onBreak: true,
          completedThisWeek: 1,
          targetThisWeek: 1,
          weeksInARow: 3,
        });
        // Following full-break week (Dec 28–Jan 3) stays at 3 weeks in a row
        expect(timed.listHabits({ dateKey: "2026-12-30" })[0]).toMatchObject({
          onBreak: true,
          targetThisWeek: 0,
          weeksInARow: 3,
        });
        // Returning week (Jan 4): 5/wk resumes cleanly, still carrying 3 weeks in a row
        expect(timed.listHabits({ dateKey: "2027-01-04" })[0]).toMatchObject({
          onBreak: false,
          targetThisWeek: 5,
          weeksInARow: 3,
        });
      } finally {
        timed.close();
      }
    });

    it("counts the time a habit was archived as a break when restored, and reverts cleanly on Undo (#97)", () => {
      let now = new Date("2026-12-07T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const meditate = timed.createHabit({ title: "Meditate", targetPerWeek: 5 });
        for (const mon of ["2026-12-07", "2026-12-14"]) {
          for (const offset of [0, 1, 2, 3, 4]) {
            timed.logHabit({
              habitId: meditate.id,
              dateKey: shiftDateKey(mon, offset),
              completed: true,
            });
          }
        }
        // Archive on Monday Dec 21
        now = new Date("2026-12-21T10:00:00");
        timed.updateHabit(meditate.id, { archivedAt: now.toISOString() });

        // Restore two weeks later on Monday Jan 4
        now = new Date("2027-01-04T10:00:00");
        timed.updateHabit(meditate.id, { archivedAt: null }, { batchId: "restore-meditate" });

        const restored = timed.listHabits({ dateKey: "2027-01-04" })[0];
        expect(restored?.habit.breaks).toEqual([{ from: "2026-12-21", to: "2027-01-03" }]);
        expect(restored?.weeksInARow).toBe(2);
        expect(
          timed.getMetricsSummary({ days: 14, dateKey: "2027-01-03" }).habits[0],
        ).toMatchObject({ daysDone: 0, daysPlanned: 0 });

        // Undo restore re-archives and removes the auto-recorded break
        timed.undoBatch("restore-meditate");
        expect(timed.getHabit(meditate.id)?.archivedAt).not.toBeNull();
        expect(timed.getHabit(meditate.id)?.breaks).toEqual([]);
      } finally {
        timed.close();
      }
    });

    it("gives a habit created on Thursday a fair first-week share matching Metrics (#97)", () => {
      let now = new Date("2026-12-24T12:00:00"); // Thursday
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const stretch = timed.createHabit({ title: "Stretch", targetPerWeek: 5 });
        // 4 active days (Thu–Sun): round(5 * 4 / 7) = 3, matching Metrics
        expect(timed.listHabits({ dateKey: "2026-12-24" })[0]).toMatchObject({
          completedThisWeek: 0,
          targetThisWeek: 3,
          daysToSpare: 1,
          weeksInARow: 0,
        });
        expect(timed.getMetricsSummary({ days: 7, dateKey: "2026-12-27" }).habits[0]).toMatchObject(
          { daysDone: 0, daysPlanned: 3 },
        );

        // Doing it 3 days in its first week meets the fair share and starts a streak
        for (const day of ["2026-12-24", "2026-12-25", "2026-12-26"]) {
          timed.logHabit({ habitId: stretch.id, dateKey: day, completed: true });
        }
        now = new Date("2026-12-28T10:00:00"); // Next Monday
        expect(timed.listHabits({ dateKey: "2026-12-28" })[0]).toMatchObject({
          targetThisWeek: 5,
          weeksInARow: 1,
        });
      } finally {
        timed.close();
      }
    });

    it("pauses and resumes all active habits in one undoable batch, and reorders habits with Undo/Redo (#97)", () => {
      const a = core.createHabit({ title: "First", targetPerWeek: 5 });
      const b = core.createHabit({ title: "Second", targetPerWeek: 5 });
      const c = core.createHabit({ title: "Third", targetPerWeek: 5 });

      const titles = () => core.listHabits({ dateKey: TUESDAY }).map((h) => h.habit.title);
      expect(titles()).toEqual(["First", "Second", "Third"]);

      // Reorder: move Third to the top, Second to the end
      core.reorderHabits({ ids: [c.id, a.id, b.id] }, { batchId: "reorder-1" });
      expect(titles()).toEqual(["Third", "First", "Second"]);

      // Undo and Redo reorder
      core.undoBatch("reorder-1");
      expect(titles()).toEqual(["First", "Second", "Third"]);
      core.redoBatch("reorder-1");
      expect(titles()).toEqual(["Third", "First", "Second"]);

      // Pause all active habits at once, then undo and redo
      core.setHabitsBreak(
        { action: "start", from: TUESDAY, to: "2026-12-27" },
        { batchId: "break-all" },
      );
      expect(core.listHabits({ dateKey: TUESDAY }).every((h) => h.onBreak)).toBe(true);
      core.undoBatch("break-all");
      expect(core.listHabits({ dateKey: TUESDAY }).every((h) => !h.onBreak)).toBe(true);
      core.redoBatch("break-all");
      expect(core.listHabits({ dateKey: TUESDAY }).every((h) => h.onBreak)).toBe(true);

      // End break on all active habits
      core.setHabitsBreak({ action: "end", from: TUESDAY }, { batchId: "end-all" });
      expect(core.listHabits({ dateKey: TUESDAY }).every((h) => !h.onBreak)).toBe(true);
    });

    it("shortens and bounds an existing habit break with clean Undo/Redo and returns empty habits on no-op", () => {
      let now = new Date("2026-12-20T10:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const walk = timed.createHabit({ title: "Walk", targetPerWeek: 5 });

        // Start an open-ended break on Sun Dec 20
        timed.setHabitsBreak({
          habitIds: [walk.id],
          action: "start",
          from: "2026-12-20",
          to: null,
        });
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: null }]);

        // On Tue Dec 22, bound the open-ended break to Dec 30 (preserving original start Dec 20)
        now = new Date("2026-12-22T10:00:00");
        const bound = timed.setHabitsBreak(
          { habitIds: [walk.id], action: "start", from: "2026-12-22", to: "2026-12-30" },
          { batchId: "bound-break" },
        );
        expect(bound.habits).toHaveLength(1);
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: "2026-12-30" }]);

        // Undo reverts to open-ended; Redo bounds it again
        timed.undoBatch("bound-break");
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: null }]);
        timed.redoBatch("bound-break");
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: "2026-12-30" }]);

        // Shorten the bounded break from Dec 30 to Dec 25
        const shortened = timed.setHabitsBreak(
          { habitIds: [walk.id], action: "start", from: "2026-12-22", to: "2026-12-25" },
          { batchId: "shorten-break" },
        );
        expect(shortened.habits).toHaveLength(1);
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: "2026-12-25" }]);

        // Undo restores Dec 30; Redo re-applies Dec 25
        timed.undoBatch("shorten-break");
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: "2026-12-30" }]);
        timed.redoBatch("shorten-break");
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: "2026-12-25" }]);

        // Re-submitting the exact same end date is a no-op with zero updated habits and no event
        const noop = timed.setHabitsBreak(
          { habitIds: [walk.id], action: "start", from: "2026-12-22", to: "2026-12-25" },
          { batchId: "noop-break" },
        );
        expect(noop.habits).toEqual([]);
        expect(timed.listEvents({ limit: 5 }).some((ev) => ev.batchId === "noop-break")).toBe(
          false,
        );

        // Archiving and restoring while already inside a longer break preserves the longer break
        timed.setHabitsBreak({
          habitIds: [walk.id],
          action: "start",
          from: "2026-12-22",
          to: "2027-01-10",
        });
        timed.updateHabit(walk.id, { archivedAt: "2026-12-22T12:00:00.000Z" });
        now = new Date("2026-12-26T10:00:00");
        timed.updateHabit(walk.id, { archivedAt: null });
        expect(timed.getHabit(walk.id)?.breaks).toEqual([{ from: "2026-12-20", to: "2027-01-10" }]);
      } finally {
        timed.close();
      }
    });

    it("tracks daily numeric targets, partial amounts, weekly/all-time sums, all notes history, and JSON export/import round-trip (#97, #126)", () => {
      const pushups = core.createHabit({
        title: "Push-ups",
        targetPerWeek: 5,
        dailyTarget: 30,
        unit: "push-ups",
      });
      const read = core.createHabit({ title: "Read", targetPerWeek: 7 });

      // Custom order: Read first, Push-ups second
      core.reorderHabits({ ids: [read.id, pushups.id] });

      // Log a note older than 26 weeks (> 182 days before 2026-12-22)
      core.logHabit({
        habitId: pushups.id,
        dateKey: "2026-01-10",
        completed: true,
        value: 30,
        note: "Very first session",
      });
      // Last week: 80 push-ups across 2 full days + 1 partial day (20)
      core.logHabit({ habitId: pushups.id, dateKey: "2026-12-14", value: 30 });
      core.logHabit({ habitId: pushups.id, dateKey: "2026-12-16", value: 30 });
      core.logHabit({ habitId: pushups.id, dateKey: "2026-12-18", value: 20, note: "Sore arms" });
      // This week: 45 on Monday (ticked), 15 on Tuesday (partial, NOT ticked)
      core.logHabit({ habitId: pushups.id, dateKey: MONDAY, value: 45 });
      core.logHabit(
        { habitId: pushups.id, dateKey: TUESDAY, value: 15, note: "Morning set" },
        { batchId: "partial-tue" },
      );

      const entry = core.listHabits({ dateKey: TUESDAY }).find((h) => h.habit.id === pushups.id);
      expect(entry).toMatchObject({
        completedToday: false,
        valueToday: 15,
        completedThisWeek: 1,
        totalThisWeek: 60,
        totalLastWeek: 80,
        totalValue: 170,
        totalCompletions: 4,
      });

      // Reaching 30 ticks Tuesday automatically
      core.logHabit({ habitId: pushups.id, dateKey: TUESDAY, value: 32 }, { batchId: "hit-goal" });
      expect(
        core.listHabits({ dateKey: TUESDAY }).find((h) => h.habit.id === pushups.id),
      ).toMatchObject({
        completedToday: true,
        valueToday: 32,
        completedThisWeek: 2,
        totalThisWeek: 77,
      });

      // Undo reverts Tuesday back to 15 (unchecked)
      core.undoBatch("hit-goal");
      expect(
        core.listHabits({ dateKey: TUESDAY }).find((h) => h.habit.id === pushups.id),
      ).toMatchObject({
        completedToday: false,
        valueToday: 15,
        completedThisWeek: 1,
        totalThisWeek: 60,
      });

      // listHabitNotes returns ALL notes newest first, including > 26 weeks old
      expect(core.listHabitNotes(pushups.id)).toEqual([
        { dateKey: TUESDAY, completed: false, value: 15, note: "Morning set" },
        { dateKey: "2026-12-18", completed: false, value: 20, note: "Sore arms" },
        { dateKey: "2026-01-10", completed: true, value: 30, note: "Very first session" },
      ]);

      // Add a break so JSON export/import round-trips breaks, order, dailyTarget, unit, and entry values
      core.setHabitsBreak({
        habitIds: [pushups.id],
        action: "start",
        from: "2026-12-25",
        to: "2026-12-27",
      });

      const exported = buildWorkspaceJsonExport(core);
      const importedCore = new B4WorkCore(":memory:");
      try {
        const imported = commitWorkspaceImport(importedCore, {
          format: "b4work_json",
          content: JSON.stringify(exported),
        });
        const importedHabits = importedCore.listHabits({ dateKey: TUESDAY });
        expect(importedHabits.map((h) => h.habit.title)).toEqual(["Read", "Push-ups"]);
        const importedPushups = importedHabits[1];
        expect(importedPushups?.habit).toMatchObject({
          title: "Push-ups",
          dailyTarget: 30,
          unit: "push-ups",
          breaks: [{ from: "2026-12-25", to: "2026-12-27" }],
        });
        expect(importedPushups).toMatchObject({
          completedToday: false,
          valueToday: 15,
          totalThisWeek: 60,
          totalLastWeek: 80,
          totalValue: 170,
        });
        expect(importedCore.listHabitNotes(importedPushups?.habit.id ?? "")).toHaveLength(3);

        // Undo of import cleans up imported habits and entries
        importedCore.undoBatch(imported.batchId);
        expect(importedCore.listHabits({ dateKey: TUESDAY })).toEqual([]);
      } finally {
        importedCore.close();
      }
    });
  });

  describe("DoS date guards and invalid order key handling", () => {
    it("rejects out-of-range dates in listHabits and bounds describeWeeks for 9999-12-31 and legacy 0100-01-01 rows", () => {
      const walk = make(2, ["2026-12-14", "2026-12-16", "2026-12-21", "2026-12-22"]);

      expect(() => core.listHabits({ dateKey: "9999-12-31" })).toThrow(/not a valid calendar date/);
      expect(() => core.listHabits({ dateKey: "0100-01-01" })).toThrow(/not a valid calendar date/);

      // Direct describeWeeks at year 9999 (5-digit overflow boundary) terminates immediately
      const t0 = performance.now();
      const overflowRes = describeWeeks(
        new Map([["9999-12-27", 2]]),
        {
          targetPerWeek: 2,
          targetHistory: [],
          createdAt: "2026-12-22T12:00:00.000Z",
          archivedAt: null,
          breaks: [],
        },
        "9999-12-31",
        null,
      );
      expect(overflowRes.completedThisWeek).toBe(2);
      expect(overflowRes.weeksInARow).toBe(1);
      expect(performance.now() - t0).toBeLessThan(200);

      // Legacy SQLite habit_entries row from 0100-01-01 never hangs and preserves the current streak
      core.conn.db
        .prepare(
          `INSERT INTO habit_entries (id, habit_id, date_key, completed, value, note, created_at, updated_at)
           VALUES ('legacy-ancient', ?, '0100-01-01', 1, NULL, '', '2026-12-22T12:00:00.000Z', '2026-12-22T12:00:00.000Z')`,
        )
        .run(walk.id);

      const t1 = performance.now();
      const [entry] = core.listHabits({ dateKey: SUNDAY });
      expect(performance.now() - t1).toBeLessThan(200);
      expect(entry?.weeksInARow).toBe(2);
      expect(entry?.mostWeeksInARow).toBeGreaterThanOrEqual(2);
    });

    it("rejects invalid habit order keys and cleanly rebalances corrupted legacy positions", () => {
      const first = core.createHabit({ title: "First", targetPerWeek: 5 });
      const second = core.createHabit({ title: "Second", targetPerWeek: 5 });

      expect(() => core.createHabit({ title: "Zero", position: "0" })).toThrow(/Invalid order key/);
      expect(() => core.createHabit({ title: "Frac zero", position: "a10" })).toThrow(
        /Invalid order key/,
      );
      expect(() => core.updateHabit(first.id, { position: "a10" })).toThrow(/Invalid order key/);

      // Corrupt existing SQLite position to an unparseable trailing character '~' (> 'z')
      core.conn.db.prepare("UPDATE habits SET position = '~' WHERE id = ?").run(second.id);

      // Creating a new habit recovers via clean rebalance instead of crashing with 500
      const third = core.createHabit({ title: "Third", targetPerWeek: 5 });
      expect(isValidOrderKey(third.position)).toBe(true);
      const afterCreate = core.listHabits({ dateKey: TUESDAY });
      expect(afterCreate.map((h) => h.habit.title)).toEqual(["First", "Second", "Third"]);
      expect(afterCreate.every((h) => isValidOrderKey(h.habit.position))).toBe(true);

      // Reordering habits with a legacy invalid position ("a10") replaces it with fresh valid slots
      core.conn.db.prepare("UPDATE habits SET position = 'a10' WHERE id = ?").run(first.id);
      const reordered = core.reorderHabits({ ids: [third.id, first.id, second.id] });
      expect(reordered.every((h) => isValidOrderKey(h.position))).toBe(true);
      expect(core.listHabits({ dateKey: TUESDAY }).map((h) => h.habit.title)).toEqual([
        "Third",
        "First",
        "Second",
      ]);
    });

    it("rejects sub-cent dailyTarget with VALIDATION instead of SQLite CHECK 500, keeps updateHabit Undo intact, and clears sub-cent logged values to null", () => {
      // Schema rejects sub-cent dailyTarget (< 0.01) and accepts 0.01; roundHabitValue avoids -0
      expect(HabitDailyTargetSchema.safeParse(0.001).success).toBe(false);
      expect(HabitDailyTargetSchema.safeParse(0.004).success).toBe(false);
      expect(HabitDailyTargetSchema.safeParse(0.009).success).toBe(false);
      expect(HabitDailyTargetSchema.safeParse(0.01).success).toBe(true);
      expect(Object.is(roundHabitValue(-0.001), 0)).toBe(true);

      // Sub-cent positive dailyTarget (< 0.005) rounds to 0 -> must fail with VALIDATION (422), never SQLite CHECK
      for (const badTarget of [0.001, 0.004, 0, -1]) {
        let caught: unknown;
        try {
          core.createHabit({ title: "Bad target", dailyTarget: badTarget });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(B4WorkError);
        expect((caught as B4WorkError).code).toBe("VALIDATION");
      }

      // Minimum valid dailyTarget (0.01) succeeds cleanly
      const habit = core.createHabit({
        title: "Drops",
        targetPerWeek: 5,
        dailyTarget: 0.01,
        unit: "ml",
      });
      expect(habit.dailyTarget).toBe(0.01);

      // updateHabit rejects sub-cent dailyTarget without corrupting stored value or event log
      let updateErr: unknown;
      try {
        core.updateHabit(habit.id, { dailyTarget: 0.001 }, { batchId: "bad-update" });
      } catch (err) {
        updateErr = err;
      }
      expect(updateErr).toBeInstanceOf(B4WorkError);
      expect((updateErr as B4WorkError).code).toBe("VALIDATION");
      expect(core.getHabit(habit.id)?.dailyTarget).toBe(0.01);

      // Valid update + Undo works cleanly
      core.updateHabit(habit.id, { dailyTarget: 2.5 }, { batchId: "good-update" });
      expect(core.getHabit(habit.id)?.dailyTarget).toBe(2.5);
      core.undoBatch("good-update");
      expect(core.getHabit(habit.id)?.dailyTarget).toBe(0.01);

      // logHabit with sub-cent positive value rounds to 0 -> clears to null instead of persisting bogus value: 0
      core.logHabit({ habitId: habit.id, dateKey: MONDAY, value: 1.5 });
      const cleared = core.logHabit({ habitId: habit.id, dateKey: MONDAY, value: 0.001 });
      expect(cleared.value).toBeNull();
      expect(cleared.completed).toBe(false);
      const dayAfterClear = core
        .getHabitHistory(habit.id, { dateKey: TUESDAY, days: 2 })
        .find((d) => d.dateKey === MONDAY);
      expect(dayAfterClear?.value).toBeUndefined();

      // insertImportedHabitEntries normalizes sub-cent value to null rather than persisting 0
      core.insertImportedHabitEntries(habit.id, [
        { dateKey: "2026-12-19", completed: false, value: 0.004, note: "Trace" },
        { dateKey: "2026-12-20", completed: true, value: 0.01, note: "Full" },
      ]);
      const history = core.getHabitHistory(habit.id, { dateKey: TUESDAY, days: 4 });
      expect(history.find((d) => d.dateKey === "2026-12-19")).toMatchObject({
        completed: false,
        note: "Trace",
      });
      expect(history.find((d) => d.dateKey === "2026-12-19")?.value).toBeUndefined();
      expect(history.find((d) => d.dateKey === "2026-12-20")?.value).toBe(0.01);

      // applyHabitFieldMap rounds before checking > 0 so replaying sub-cent values never hits SQLite CHECK
      const ctx = (core as unknown as { ctx: CoreContext }).ctx;
      const applied = applyHabitFieldMap(ctx, habit, { dailyTarget: 0.001 });
      expect(applied.dailyTarget).toBeNull();
      expect(applied.unit).toBe("");
    });
  });
});
