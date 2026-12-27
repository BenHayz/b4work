import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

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
});
