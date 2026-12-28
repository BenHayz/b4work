import type { BootstrapActiveCycle, Item } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { describe, expect, it } from "vitest";
import { formatEffortToDo } from "../lib/dayEffort.ts";
import { periodOf } from "../modules/calendar/days.ts";
import {
  effortOfEntries,
  entriesByDay,
  minutesToDo,
  packCyclesForWeek,
  previewDayEffort,
} from "../modules/calendar/entries.ts";
import { makeItem, TODAY } from "./fixtures.tsx";

// Loaded by path so the web bundle never depends on core directly
const CORE = "../../../../packages/core/src/index.ts";

const due = (dateKey: string) => `${dateKey}T23:59:59.000Z`;
const isClosed = (item: Item) => item.completedAt !== null;

describe("calendar entries, effort totals, drag preview, and cycle lanes", () => {
  it("expands multi-day imported events onto every day in the visible window with day N of M", () => {
    const trip = makeItem("Trip to the coast", {
      scheduledFor: "2026-12-21",
      meta: { connector: "ics", allDay: true, endDate: "2026-12-25" },
    });
    const days = entriesByDay({
      items: [trip],
      repeating: [],
      time: { from: "2026-12-22", to: "2026-12-24", todayKey: TODAY },
      isClosed,
    });

    expect([...days.keys()].sort()).toEqual(["2026-12-22", "2026-12-23", "2026-12-24"]);
    expect(days.get("2026-12-22")?.[0]?.span).toEqual({ day: 2, total: 5 });
    expect(days.get("2026-12-23")?.[0]?.span).toEqual({ day: 3, total: 5 });
    expect(days.get("2026-12-24")?.[0]?.span).toEqual({ day: 4, total: 5 });
  });

  it("counts unscheduled due items in minutesToDo without double-counting planned+due items", () => {
    const planned = makeItem("Work", { scheduledFor: TODAY, estimatedMinutes: 150 });
    const plannedAndDueSameDay = makeItem("Report", {
      scheduledFor: TODAY,
      dueAt: due(TODAY),
      estimatedMinutes: 60,
    });
    const unscheduledDueToday = makeItem("Tax form", {
      scheduledFor: null,
      dueAt: due(TODAY),
      estimatedMinutes: 120,
    });
    const plannedElsewhereDueToday = makeItem("Invoice", {
      scheduledFor: "2026-12-21",
      dueAt: due(TODAY),
      estimatedMinutes: 90,
    });
    const unestimatedTask = makeItem("Sheet 2", { scheduledFor: TODAY, estimatedMinutes: null });
    const allDayHoliday = makeItem("Holiday", {
      scheduledFor: TODAY,
      estimatedMinutes: null,
      meta: { connector: "ics", allDay: true, endDate: "2026-12-26" },
    });
    const doneItem = makeItem("Done", {
      scheduledFor: TODAY,
      estimatedMinutes: 45,
      completedAt: `${TODAY}T08:00:00.000Z`,
    });

    const days = entriesByDay({
      items: [
        planned,
        plannedAndDueSameDay,
        unscheduledDueToday,
        plannedElsewhereDueToday,
        unestimatedTask,
        allDayHoliday,
        doneItem,
      ],
      repeating: [],
      time: { from: "2026-12-21", to: "2026-12-27", todayKey: TODAY },
      isClosed,
    });

    const todayEntries = days.get(TODAY) ?? [];
    // 150 (Work) + 60 (Report, counted once) + 120 (Tax form, unscheduled due) = 330m
    // Invoice (90m) is planned for Dec 21, so it counts on Dec 21, not Dec 22!
    expect(minutesToDo(todayEntries)).toBe(330);
    // Sheet 2 is unestimated; all-day ICS Holiday is exempt from "without an estimate".
    expect(effortOfEntries(todayEntries)).toEqual({ minutes: 330, unestimatedCount: 1 });
    expect(formatEffortToDo(effortOfEntries(todayEntries))).toEqual({
      text: "~5h 30m to do, and 1 without an estimate",
      overCapacity: false,
    });
    expect(formatEffortToDo(effortOfEntries(todayEntries), 300)).toEqual({
      text: "~5h 30m, of 5h, and 1 without an estimate",
      overCapacity: true,
    });
    expect(minutesToDo(days.get("2026-12-21") ?? [])).toBe(90);
  });

  it("previews live day effort while dragging items without double-counting unscheduled due items", () => {
    const existing = makeItem("Morning work", { scheduledFor: TODAY, estimatedMinutes: 240 });
    const unscheduledDue = makeItem("Tax form", {
      scheduledFor: null,
      dueAt: due(TODAY),
      estimatedMinutes: 120,
    });
    const otherTask = makeItem("Workshop", { scheduledFor: null, estimatedMinutes: 90 });
    const days = entriesByDay({
      items: [existing, unscheduledDue],
      repeating: [],
      time: { from: "2026-12-21", to: "2026-12-27", todayKey: TODAY },
      isClosed,
    });
    const todayEntries = days.get(TODAY) ?? [];
    expect(minutesToDo(todayEntries)).toBe(360);

    // Dragging an unscheduled item adds its estimate
    expect(previewDayEffort(todayEntries, TODAY, { item: otherTask })).toEqual({
      minutes: 450,
      unestimatedCount: 0,
    });
    // Dragging Tax form (already unscheduled-due on TODAY) onto TODAY does NOT double-count it
    expect(previewDayEffort(todayEntries, TODAY, { item: unscheduledDue })).toEqual({
      minutes: 360,
      unestimatedCount: 0,
    });
    // Dragging a planned entry from another day adds its estimate
    const movedFromTomorrow = makeItem("Audit", {
      scheduledFor: "2026-12-23",
      estimatedMinutes: 60,
    });
    expect(
      previewDayEffort(todayEntries, TODAY, {
        entry: {
          key: `planned:${movedFromTomorrow.id}`,
          item: movedFromTomorrow,
          kind: "planned",
          dateKey: "2026-12-23",
          isDue: false,
          isClosed: false,
        },
      }),
    ).toEqual({ minutes: 420, unestimatedCount: 0 });
  });

  it("packs overlapping and back-to-back cycles cleanly across a calendar week", () => {
    const week = [
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
      "2027-01-03",
    ];
    const makeCycle = (
      id: string,
      name: string,
      startDate: string,
      endDate: string,
    ): BootstrapActiveCycle => ({
      id,
      spaceId: "space-1",
      spaceName: "Work",
      spaceSlug: "work",
      spaceColor: "#346bf1",
      name,
      status: "active",
      startDate,
      endDate,
      completedItems: 2,
      totalItems: 5,
      inProgressItems: 1,
      percentComplete: 40,
    });

    const lanes = packCyclesForWeek(
      [
        makeCycle("c1", "Year-end sprint", "2026-12-21", "2026-12-30"),
        makeCycle("c2", "New year kick", "2026-12-31", "2027-01-08"),
        makeCycle("c3", "Parallel launch", "2026-12-29", "2027-01-02"),
      ],
      week,
    );

    // c1 (Mon-Wed) and c2 (Thu-Sun) share lane 0; c3 (Tue-Sat) overlaps and stacks onto lane 1
    expect(lanes).toHaveLength(2);
    expect(lanes[0]).toMatchObject([
      { cycle: { id: "c1" }, startCol: 1, endCol: 3, startsThisWeek: false, endsThisWeek: true },
      { cycle: { id: "c2" }, startCol: 4, endCol: 7, startsThisWeek: true, endsThisWeek: false },
    ]);
    expect(lanes[1]).toMatchObject([
      { cycle: { id: "c3" }, startCol: 2, endCol: 6, startsThisWeek: true, endsThisWeek: true },
    ]);
  });

  it("matches the outbound .ics feed on every day of January and February 2027 (#79)", async () => {
    const coreMod = (await import(/* @vite-ignore */ CORE)) as {
      B4WorkCore: new (
        dbPath: string,
        opts?: { clock?: () => Date },
      ) => {
        createSpace: (input: { name: string; template: "life_area" }) => { space: { id: string } };
        createItem: (input: Record<string, unknown>) => Item;
        exportCalendarIcs: (opts?: { now?: Date }) => string;
        close: () => void;
      };
      parseIcsEvents: (ics: string) => Array<{ uid: string; summary: string; dateKey: string }>;
    };

    const refNow = new Date(2026, 11, 27, 12, 0, 0);
    const todayKey = "2026-12-27";
    const core = new coreMod.B4WorkCore(":memory:", { clock: () => refNow });
    try {
      const { space: home } = core.createSpace({ name: "Home", template: "life_area" });
      const water = core.createItem({
        spaceId: home.id,
        title: "Water the plants",
        scheduledFor: "2026-12-28",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const stretch = core.createItem({
        spaceId: home.id,
        title: "Stretch",
        scheduledFor: "2026-12-26",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      const rent = core.createItem({
        spaceId: home.id,
        title: "Pay the rent",
        dueAt: due("2027-01-01"),
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });
      const dentist = core.createItem({
        spaceId: home.id,
        title: "Dentist",
        scheduledFor: "2027-01-05",
      });

      const allItems = [water, stretch, rent, dentist];
      const repeating = allItems.filter((item) => item.repeatRule !== null);
      const icsEvents = coreMod.parseIcsEvents(core.exportCalendarIcs({ now: refNow }));

      for (const monthStart of ["2027-01-01", "2027-02-01"]) {
        const period = periodOf("month", monthStart);
        const calendarDays = entriesByDay({
          items: allItems,
          repeating,
          time: { from: period.from, to: period.to, todayKey },
          isClosed,
        });

        const icsByDay = new Map<string, string[]>();
        for (const ev of icsEvents) {
          if (ev.dateKey < period.from || ev.dateKey > period.to) continue;
          const title = ev.summary.replace(/^↻ /, "").replace(/^\[Due\] /, "");
          const list = icsByDay.get(ev.dateKey) ?? [];
          list.push(title);
          icsByDay.set(ev.dateKey, list);
        }

        for (let day = period.from; day <= period.to; day = shiftDateKey(day, 1)) {
          const calTitles = (calendarDays.get(day) ?? []).map((e) => e.item.title).sort();
          const icsTitles = (icsByDay.get(day) ?? []).sort();
          expect(icsTitles, `month ${monthStart}, day ${day}`).toEqual(calTitles);
        }
      }
    } finally {
      core.close();
    }
  });
});
