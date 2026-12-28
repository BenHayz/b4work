import { describe, expect, it } from "vitest";
import { shiftDateKeyMonths } from "../date.ts";
import {
  BUILTIN_SMART_VIEW_BY_ID,
  BUILTIN_SMART_VIEWS,
  resolveSmartViewFilterToListQuery,
} from "../smartViews.ts";
import { OPEN_ITEM_FACTS } from "../spaceOverview.ts";

describe("the views everyone has", () => {
  it("are called the same as the numbers on the overview of a Space", () => {
    const names = BUILTIN_SMART_VIEWS.map(({ name }) => name);
    for (const { key, label } of OPEN_ITEM_FACTS) {
      // What is put off until later has a list of its own, in the Intake
      if (key !== "later") expect(names).toContain(label);
    }
  });

  it("includes Started, No day yet, and Untouched for a long time and resolves untouchedDays filters", () => {
    const started = BUILTIN_SMART_VIEW_BY_ID.get("builtin:started");
    expect(started).toMatchObject({
      name: "Started",
      requiresAgents: false,
      filter: { statusGroups: ["in_progress"], includeCompleted: false },
    });
    expect(resolveSmartViewFilterToListQuery(started?.filter ?? {}, "2026-12-22")).toEqual({
      statusGroup: ["in_progress"],
      includeCompleted: false,
    });

    const noDay = BUILTIN_SMART_VIEW_BY_ID.get("builtin:no_day");
    expect(noDay).toMatchObject({
      name: "No day yet",
      requiresAgents: false,
      filter: { planned: ["none"], includeCompleted: false },
    });
    expect(resolveSmartViewFilterToListQuery(noDay?.filter ?? {}, "2026-12-22")).toEqual({
      planned: ["none"],
      date: "2026-12-22",
      includeCompleted: false,
    });

    const untouched = BUILTIN_SMART_VIEW_BY_ID.get("builtin:untouched");
    if (!untouched) throw new Error("Expected builtin:untouched view");
    expect(untouched).toMatchObject({
      name: "Untouched for a long time",
      requiresAgents: false,
      filter: {
        statusGroups: ["backlog", "todo"],
        waitingOn: ["none"],
        untouchedDays: 90,
        includeCompleted: false,
      },
    });
    expect(resolveSmartViewFilterToListQuery(untouched.filter, "2026-12-22")).toEqual({
      statusGroup: ["backlog", "todo"],
      waitingOn: ["none"],
      updatedBefore: "2026-09-23",
      sortBy: "updatedAt",
      sortDir: "asc",
      includeCompleted: false,
    });

    expect(
      resolveSmartViewFilterToListQuery(
        { blockedState: "all", dueWindow: "any", untouchedDays: 30, includeCompleted: false },
        "2026-12-22",
      ),
    ).toEqual({
      updatedBefore: "2026-11-22",
      sortBy: "updatedAt",
      sortDir: "asc",
      includeCompleted: false,
    });
  });

  it("shifts calendar months cleanly with month-end clamping", () => {
    expect(shiftDateKeyMonths("2026-12-22", 1)).toBe("2027-01-22");
    expect(shiftDateKeyMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(shiftDateKeyMonths("2028-01-31", 1)).toBe("2028-02-29");
    expect(shiftDateKeyMonths("2026-03-31", 1)).toBe("2026-04-30");
  });
});
