import type { Actor, MetricsSummary } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const TODAY = "2026-12-22";
const YESTERDAY = "2026-12-21";
const AGENT: Actor = { type: "agent", id: "claude-code" };

describe("What got done", () => {
  const systemTimeZone = process.env.TZ;
  let core: B4WorkCore;

  beforeEach(() => {
    process.env.TZ = "America/New_York"; // An evening there is already the next day in UTC
    const startedAt = Date.now();
    const nyNoon = new Date(`${TODAY}T12:00:00`).getTime();
    core = new B4WorkCore(":memory:", { clock: () => new Date(nyNoon + (Date.now() - startedAt)) });
  });

  afterEach(() => {
    core.close();
    if (systemTimeZone === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = systemTimeZone;
  });

  const at = (dateKey: string, time = "10:00") => new Date(`${dateKey}T${time}:00`).toISOString();
  const summarize = (days = 14, dateKey = TODAY) => core.getMetricsSummary({ days, dateKey });
  const makeSpace = (name: string) => core.createSpace({ name, template: "project" }).space;

  const finish = (
    title: string,
    completedAt: string,
    { actor, spaceId = null }: { actor?: Actor; spaceId?: string | null } = {},
  ) => {
    const { id } = core.createItem({ title, spaceId });
    return core.updateItem(id, { completedAt }, { actor });
  };
  const focus = (minutes: number, dateKey = TODAY, about: { itemId?: string } = {}) =>
    core.logManualFocusSession({ actualMinutes: minutes, dateKey, label: "Focus", ...about });

  /** The days that have something, such as `{ "2026-12-22": 2 }`. */
  const daysWith = (summary: MetricsSummary, what: "itemsDone" | "focusMinutes" | "habitsDone") =>
    Object.fromEntries(
      summary.days.filter((day) => day[what] > 0).map((day) => [day.dateKey, day[what]]),
    );
  const spacesOf = (summary: MetricsSummary) =>
    summary.spaces.map(({ space, itemsDone, focusMinutes }) => [
      space?.name ?? null,
      itemsDone,
      focusMinutes,
    ]);

  describe("items", () => {
    it("count on the day they were finished here", () => {
      finish("Late in the evening", at(YESTERDAY, "23:30"));
      finish("Early in the morning", at(TODAY, "00:10"));
      finish("Noted down in another time zone", "2026-12-22T09:00:00+09:00"); // The 21st here
      core.createItem({ title: "Still to do" });

      const summary = summarize();
      expect(summary.days).toHaveLength(14);
      expect(summary.days[0]?.dateKey).toBe("2026-12-09");
      expect(summary.days.at(-1)?.dateKey).toBe(TODAY);
      expect(daysWith(summary, "itemsDone")).toEqual({ [YESTERDAY]: 2, [TODAY]: 1 });
      expect(summary.total.itemsDone).toBe(3);
    });

    it("are compared with the same number of days before", () => {
      finish("The first of these days", at("2026-12-09", "00:00"));
      finish("The last one before", at("2026-12-08", "23:59"));
      finish("The first one before", at("2026-11-25", "00:00"));
      finish("Too long ago", at("2026-11-24", "23:59"));
      finish("Later than the day that is asked for", at("2026-12-23"));

      const { total, before } = summarize();
      expect([total.itemsDone, before.itemsDone]).toEqual([1, 2]);
    });

    it("still count once they are in the archive, but not when they are deleted", () => {
      const space = makeSpace("Old project");
      core.updateItem(finish("Archived", at(TODAY)).id, { archivedAt: at(TODAY) });
      core.deleteItem(finish("Deleted", at(TODAY)).id);
      finish("In a deleted Space", at(TODAY), { spaceId: space.id });
      core.deleteSpace(space.id);

      expect(summarize().total.itemsDone).toBe(1);
    });

    it("are done by an agent when it finished them, not when it did something else", () => {
      finish("By the user", at(TODAY));
      finish("By an agent", at(TODAY), { actor: AGENT });
      const made = core.createItem({ title: "Made by an agent" }, { actor: AGENT });
      core.updateItem(made.id, { completedAt: at(TODAY) });
      const opened = finish("Opened again by an agent", at(YESTERDAY));
      core.updateItem(opened.id, { completedAt: null }, { actor: AGENT });
      core.updateItem(opened.id, { completedAt: at(TODAY) });

      const { total, doneItems } = summarize();
      expect(total).toMatchObject({ itemsDone: 4, itemsDoneByAgents: 1 });
      expect(doneItems.find((item) => item.agentId)).toMatchObject({
        title: "By an agent",
        agentId: "claude-code",
      });
    });

    it("are listed with the latest first, and all of them are counted", () => {
      const space = makeSpace("Website");
      finish("First", at("2026-12-20"));
      finish("Second", at(TODAY), { spaceId: space.id });
      expect(summarize().doneItems).toMatchObject([
        { title: "Second", dateKey: TODAY, spaceId: space.id, agentId: null },
        { title: "First", dateKey: "2026-12-20", spaceId: null, agentId: null },
      ]);

      for (let i = 0; i < 200; i += 1) finish(`Small ${i}`, at(YESTERDAY));
      const { total, doneItems } = summarize();
      expect(total.itemsDone).toBe(202);
      expect(doneItems).toHaveLength(200);
      expect(doneItems.at(-1)?.title).not.toBe("First");
    });

    it("stay with whoever finished them when that is undone and redone", () => {
      const { id } = core.createItem({ title: "By an agent" });
      core.updateItem(id, { completedAt: at(TODAY) }, { actor: AGENT, batchId: "agent-work" });
      core.undoBatch("agent-work");
      expect(summarize().total.itemsDone).toBe(0);
      core.redoBatch("agent-work");
      expect(summarize().total).toMatchObject({ itemsDone: 1, itemsDoneByAgents: 1 });
    });

    it("of the sample project only count when the user finished them", () => {
      core.addSample();
      expect(summarize().total.itemsDone).toBe(0);

      const open = core.listItems({ includeCompleted: false, topLevelOnly: true })[0];
      core.updateItem(open?.id ?? "", { completedAt: core.nowIso() });
      expect(summarize().total).toMatchObject({ itemsDone: 1, itemsDoneByAgents: 0 });
    });
  });

  describe("focus time", () => {
    it("counts for its day and for the Space that its item is in now", () => {
      const [home, work] = [makeSpace("Home"), makeSpace("Work")];
      const item = core.createItem({ title: "Moved later", spaceId: home.id });
      focus(25, YESTERDAY, { itemId: item.id });
      focus(30, TODAY, { itemId: item.id });
      core.updateItem(item.id, { spaceId: work.id });
      focus(10);
      finish("Something at home", at(TODAY), { spaceId: home.id });

      const summary = summarize();
      expect(daysWith(summary, "focusMinutes")).toEqual({ [YESTERDAY]: 25, [TODAY]: 40 });
      expect(summary.total).toMatchObject({ focusMinutes: 65, focusSessions: 3 });
      expect(spacesOf(summary)).toEqual([
        ["Home", 1, 0],
        ["Work", 0, 55],
        [null, 0, 10],
      ]);
    });

    it("leaves out sessions that were removed or canceled", () => {
      core.deleteFocusSession(focus(20).id);
      const { id } = core.startFocusSession({ label: "Given up", plannedMinutes: 15 });
      core.cancelFocusSession(id);
      focus(5, "2026-12-08");

      const { total, before } = summarize();
      expect([total.focusMinutes, before.focusMinutes]).toEqual([0, 5]);
    });

    it("is compared with the estimates of finished items", () => {
      expect(summarize().estimates).toBeNull();

      const estimate = (title: string, estimatedMinutes: number | null, minutes: number) => {
        const { id } = finish(title, at(TODAY));
        core.updateItem(id, { estimatedMinutes });
        if (minutes > 0) focus(minutes, TODAY, { itemId: id });
        return id;
      };
      const long = estimate("Took longer", 30, 45);
      focus(15, "2026-11-20", { itemId: long }); // Begun long ago
      estimate("Was quick", 60, 40);
      estimate("Without focus time", 60, 0);
      estimate("Without an estimate", null, 50);

      expect(summarize().estimates).toEqual({ items: 2, estimatedMinutes: 90, focusMinutes: 100 });
    });

    it("is gone while Today is off", () => {
      const { id } = finish("With an estimate", at(TODAY));
      core.updateItem(id, { estimatedMinutes: 30 });
      focus(20, TODAY, { itemId: id });
      core.setModuleConfig("today", { globalMode: "disabled" });

      const summary = summarize();
      expect(summary.total).toMatchObject({ itemsDone: 1, focusMinutes: 0, focusSessions: 0 });
      expect(summary.estimates).toBeNull();
    });
  });

  describe("habits", () => {
    const makeHabit = (
      title: string,
      targetPerWeek: number,
      daysDone: string[],
      spaceId?: string,
    ) => {
      const habit = core.createHabit({ title, targetPerWeek, spaceId });
      for (const dateKey of daysDone) {
        core.logHabit({ habitId: habit.id, dateKey, completed: true });
      }
    };
    const habitsOf = (summary: MetricsSummary) =>
      summary.habits.map(({ title, daysDone, daysPlanned }) => [title, daysDone, daysPlanned]);

    it("count each day, and say how many were planned since they began", () => {
      makeHabit("Since long ago", 7, ["2026-12-01", "2026-12-20", TODAY]);
      makeHabit("Since Sunday", 7, ["2026-12-20", TODAY]);
      makeHabit("New", 3, []);

      const summary = summarize();
      expect(habitsOf(summary)).toEqual([
        ["Since long ago", 2, 14],
        ["Since Sunday", 2, 3],
        ["New", 0, 1],
      ]);
      expect(daysWith(summary, "habitsDone")).toEqual({ "2026-12-20": 2, [TODAY]: 2 });
    });

    it("follow the switches for them", () => {
      const space = core.createSpace({ name: "Health", template: "habits" }).space;
      makeHabit("In a Space", 7, [TODAY], space.id);
      makeHabit("Everywhere", 7, [TODAY]);
      expect(habitsOf(summarize())).toHaveLength(2);

      core.setModuleConfig("habits", { globalMode: "per_space" });
      core.setModuleConfig("habits", { spaceId: space.id, enabled: true });
      expect(habitsOf(summarize())).toEqual([["In a Space", 1, 1]]);

      core.setModuleConfig("habits", { globalMode: "disabled" });
      expect(summarize().habits).toEqual([]);
      expect(daysWith(summarize(), "habitsDone")).toEqual({});
    });

    it("counts planned days using the goal active during each past week (#39)", () => {
      let now = new Date("2026-10-26T12:00:00");
      const timed = new B4WorkCore(":memory:", { clock: () => now });
      try {
        const swim = timed.createHabit({ title: "Swim", targetPerWeek: 3 });
        // 8 prior weeks (Oct 26 .. Dec 20) at 3 days/week + 2 days in week of Dec 21
        const start = new Date("2026-10-26T12:00:00");
        for (let w = 0; w < 8; w += 1) {
          for (const offset of [0, 2, 4]) {
            const d = new Date(start.getTime() + (w * 7 + offset) * 86_400_000);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
            timed.logHabit({ habitId: swim.id, dateKey: key, completed: true });
          }
        }
        now = new Date("2026-12-24T12:00:00");
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-21", completed: true });
        timed.logHabit({ habitId: swim.id, dateKey: "2026-12-23", completed: true });

        // Over 9 full weeks ending Sunday Dec 27 (63 days): 9 * 3 = 27 planned days
        expect(
          timed.getMetricsSummary({ days: 84, dateKey: "2026-12-27" }).habits[0],
        ).toMatchObject({ daysDone: 26, daysPlanned: 27 });

        // Raise goal to 4/wk on Thu Dec 24
        timed.updateHabit(swim.id, { targetPerWeek: 4 }, { batchId: "raise-goal" });

        // Over 9 full weeks (8 weeks at 3/wk + 1 week at 4/wk): 24 + 4 = 28 planned days (NOT 36!)
        expect(
          timed.getMetricsSummary({ days: 84, dateKey: "2026-12-27" }).habits[0],
        ).toMatchObject({ daysDone: 26, daysPlanned: 28 });

        // Weekly review for last week keeps 3 planned days while this week shows 4
        expect(timed.getWeeklyReview({ week: "last" }).done.habits[0]).toMatchObject({
          title: "Swim",
          daysDone: 3,
          daysPlanned: 3,
        });
        expect(timed.getWeeklyReview({ week: "this" }).done.habits[0]).toMatchObject({
          title: "Swim",
          daysDone: 2,
          daysPlanned: 4,
        });

        // Writing last week's review page reflects 3 of 3 days
        const lastWeekPage = timed.writeWeeklyPage({ week: "last" }).page;
        expect(lastWeekPage.contentMd).toContain("- **Swim:** 3 of 3 days");

        // Undo reverts planned days back to 27; Redo restores 28
        timed.undoBatch("raise-goal");
        expect(
          timed.getMetricsSummary({ days: 84, dateKey: "2026-12-27" }).habits[0]?.daysPlanned,
        ).toBe(27);
        timed.redoBatch("raise-goal");
        expect(
          timed.getMetricsSummary({ days: 84, dateKey: "2026-12-27" }).habits[0]?.daysPlanned,
        ).toBe(28);
      } finally {
        timed.close();
      }
    });
  });

  describe("date ranges, Space filter, focus by item, CSV, session edit, and past weekly review (#99)", () => {
    it("summarizes past months, full years, and filters by one Space or No Space", () => {
      const kitchen = makeSpace("Kitchen");
      const garden = makeSpace("Garden");

      // October, November, and December items + focus + habits
      finish("Oct kitchen", at("2026-10-15"), { spaceId: kitchen.id });
      const novKitchen = finish("Nov kitchen", at("2026-11-12"), { spaceId: kitchen.id });
      const novArchived = finish("Nov archived kitchen", at("2026-11-20"), { spaceId: kitchen.id });
      core.updateItem(novArchived.id, { archivedAt: at("2026-11-21") });
      finish("Nov garden", at("2026-11-18"), { spaceId: garden.id });
      finish("Nov loose", at("2026-11-25"), { spaceId: null });
      finish("Dec kitchen", at("2026-12-10"), { spaceId: kitchen.id });

      focus(60, "2026-11-12", { itemId: novKitchen.id });
      focus(30, "2026-11-13", { itemId: novKitchen.id });
      focus(20, "2026-11-18", { itemId: novArchived.id });
      core.logManualFocusSession({
        actualMinutes: 40,
        dateKey: "2026-11-25",
        label: "Loose note",
        spaceId: null,
      });

      // November all Spaces (compares against October!)
      const novAll = core.getMetricsSummary({
        from: "2026-11-01",
        to: "2026-11-30",
        dateKey: TODAY,
      });
      expect(novAll.days).toHaveLength(30);
      expect(novAll.total.itemsDone).toBe(4);
      expect(novAll.before.itemsDone).toBe(1);
      expect(novAll.total.focusMinutes).toBe(150);
      // Focus time by item is longest first (90m before 20m)
      expect(novAll.focusByItem?.filter((e) => e.itemId !== null)).toEqual([
        {
          itemId: novKitchen.id,
          title: "Nov kitchen",
          spaceId: kitchen.id,
          minutes: 90,
          sessions: 2,
        },
        {
          itemId: novArchived.id,
          title: "Nov archived kitchen",
          spaceId: kitchen.id,
          minutes: 20,
          sessions: 1,
        },
      ]);

      // How long for Kitchen in November?
      const novKitchenOnly = core.getMetricsSummary({
        from: "2026-11-01",
        to: "2026-11-30",
        dateKey: TODAY,
        spaceId: kitchen.id,
      });
      expect(novKitchenOnly.total).toMatchObject({
        itemsDone: 2,
        focusMinutes: 110,
        focusSessions: 3,
      });
      expect(novKitchenOnly.before.itemsDone).toBe(1);
      expect(novKitchenOnly.doneItems.map((i) => i.title).sort()).toEqual([
        "Nov archived kitchen",
        "Nov kitchen",
      ]);

      // No Space filter
      const novLoose = core.getMetricsSummary({
        from: "2026-11-01",
        to: "2026-11-30",
        dateKey: TODAY,
        spaceId: null,
      });
      expect(novLoose.total).toMatchObject({ itemsDone: 1, focusMinutes: 40, focusSessions: 1 });

      // Full year view (365 days)
      const fullYear = core.getMetricsSummary({
        from: "2026-01-01",
        to: "2026-12-31",
        dateKey: TODAY,
      });
      expect(fullYear.days).toHaveLength(365);
      expect(fullYear.total.itemsDone).toBe(6);
      expect(fullYear.total.focusMinutes).toBe(150);
    });

    it("exports period focus sessions as spreadsheet-safe CSV filtered by Space", () => {
      const kitchen = makeSpace("Kitchen");
      const item = core.createItem({ spaceId: kitchen.id, title: '=SUM(A1), "tiles"' });
      core.logManualFocusSession({
        actualMinutes: 45,
        dateKey: "2026-11-12",
        itemId: item.id,
        note: "Grouted, sealed\nnext wall",
      });
      core.logManualFocusSession({
        actualMinutes: 20,
        dateKey: "2026-11-15",
        label: "Loose",
        spaceId: null,
      });

      const csvAll = core.exportFocusSessionsCsv({ from: "2026-11-01", to: "2026-11-30" });
      expect(csvAll.split("\r\n")[0]).toBe("Day,Space,Item,Minutes,Note");
      expect(csvAll).toContain(
        `2026-11-12,Kitchen,"'=SUM(A1), ""tiles""",45,"Grouted, sealed\nnext wall"`,
      );
      expect(csvAll).toContain("2026-11-15,,Loose,20,");

      const csvKitchen = core.exportFocusSessionsCsv({
        from: "2026-11-01",
        to: "2026-11-30",
        spaceId: kitchen.id,
      });
      expect(csvKitchen).toContain("Kitchen");
      expect(csvKitchen).not.toContain("Loose");
    });

    it("edits a completed focus session (minutes, day, item, note) with full Undo and Redo", () => {
      const kitchen = makeSpace("Kitchen");
      const itemA = core.createItem({ spaceId: kitchen.id, title: "Measure cabinets" });
      const itemB = core.createItem({ spaceId: kitchen.id, title: "Install hinges" });
      const session = core.logManualFocusSession({
        actualMinutes: 30,
        dateKey: YESTERDAY,
        itemId: itemA.id,
        note: "First pass",
      });

      // Agents cannot edit focus sessions
      expect(() =>
        core.updateFocusSession(session.id, { actualMinutes: 60 }, { actor: AGENT }),
      ).toThrow(/Only a human user/);

      const updated = core.updateFocusSession(
        session.id,
        {
          actualMinutes: 50,
          dateKey: "2026-12-19",
          itemId: itemB.id,
          note: "Finished all doors",
        },
        { batchId: "edit-focus-1" },
      );
      expect(updated).toMatchObject({
        actualMinutes: 50,
        dateKey: "2026-12-19",
        itemId: itemB.id,
        label: "Install hinges",
        note: "Finished all doors",
      });

      // Undo restores all four fields cleanly
      core.undoLatestUserAction();
      expect(
        core.listFocusSessions({ fromDateKey: "2026-12-01", toDateKey: TODAY })[0],
      ).toMatchObject({
        actualMinutes: 30,
        dateKey: YESTERDAY,
        itemId: itemA.id,
        label: "Measure cabinets",
        note: "First pass",
      });

      // Redo reapplies all four fields cleanly
      core.redoLatestUserAction();
      expect(
        core.listFocusSessions({ fromDateKey: "2026-12-01", toDateKey: TODAY })[0],
      ).toMatchObject({
        actualMinutes: 50,
        dateKey: "2026-12-19",
        itemId: itemB.id,
        label: "Install hinges",
        note: "Finished all doors",
      });
    });

    it("loads and writes a Weekly review for any older week via weekStart", () => {
      finish("October milestone", at("2026-10-14"));
      const review = core.getWeeklyReview({ date: TODAY, weekStart: "2026-10-12" });
      expect(review.from).toBe("2026-10-12");
      expect(review.to).toBe("2026-10-18");
      expect(review.done.doneItems.map((i) => i.title)).toEqual(["October milestone"]);

      const written = core.writeWeeklyPage({
        date: TODAY,
        weekStart: "2026-10-12",
        notes: "Great October week.",
      });
      expect(written.page.title).toBe("Weekly review · Oct 12 – 18, 2026");
      expect(written.page.contentMd).toContain("- October milestone\n");
      expect(written.page.contentMd).toContain("Great October week.");
    });
  });
});
