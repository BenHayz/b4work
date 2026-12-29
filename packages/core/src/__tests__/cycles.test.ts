import type { Cycle, StatusGroup } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Cycles", () => {
  let core: B4WorkCore;
  let today: string;
  let spaceId: string;

  beforeEach(() => {
    today = "2026-12-14";
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${today}T10:00:00`) });
    spaceId = core.createSpace({ name: "Website", template: "project" }).space.id;
  });

  afterEach(() => core.close());

  const statusId = (group: StatusGroup) =>
    core
      .listSpacesWithMeta()
      .find(({ space }) => space.id === spaceId)
      ?.statuses.find((status) => status.group === group)?.id;
  const makeCycle = (name: string, startDate: string, endDate: string) =>
    core.createCycle({ spaceId, name, startDate, endDate });
  const makeItem = (title: string, cycle: Cycle | null, group: StatusGroup = "todo") =>
    core.createItem({ spaceId, title, cycleId: cycle?.id, statusId: statusId(group) });

  const list = () => core.listCyclesWithProgress(spaceId);
  const states = () => Object.fromEntries(list().map(({ cycle }) => [cycle.name, cycle.status]));
  /** The titles of the items in a cycle, or of those in none. */
  const itemsIn = (cycle: Cycle | null) =>
    core
      .listItems({ spaceId, cycleId: cycle?.id ?? null })
      .map(({ title }) => title)
      .sort();

  it("run by their dates", () => {
    makeCycle("Sprint 12", "2026-12-15", "2026-12-20");
    const stateOn = (day: string) => {
      today = day;
      return states()["Sprint 12"];
    };
    expect(stateOn("2026-12-14")).toBe("upcoming");
    expect(stateOn("2026-12-15")).toBe("active");
    expect(stateOn("2026-12-20")).toBe("active");
    expect(stateOn("2026-12-21")).toBe("completed");
  });

  it("wait for someone when their time is up and something in them is open", () => {
    const sprint = makeCycle("Sprint 12", "2026-12-07", "2026-12-20");
    const text = makeItem("Write the text", sprint);
    makeItem("Buy a name", sprint, "done");
    today = "2026-12-21";
    expect(states()).toEqual({ "Sprint 12": "overdue" });

    // Nothing is left to decide once it is done after all
    core.updateItem(text.id, { statusId: statusId("done") });
    expect(states()).toEqual({ "Sprint 12": "completed" });
  });

  it("count what is in them, keeping archived finished items while leaving out canceled, archived-open, and deleted items", () => {
    const sprint = makeCycle("Sprint 12", "2026-12-07", "2026-12-20");
    expect(list()).toMatchObject([
      { totalItems: 0, completedItems: 0, inProgressItems: 0, percentComplete: 0 },
    ]);

    makeItem("Open", sprint);
    makeItem("Started", sprint, "in_progress");
    makeItem("Done", sprint, "done");
    const archivedDone = makeItem("Done and archived", sprint, "done");
    core.updateItem(archivedDone.id, { archivedAt: core.nowIso() });
    core.createItem({ spaceId, title: "Without a status", cycleId: sprint.id, statusId: null });
    makeItem("Canceled", sprint, "canceled");
    core.updateItem(makeItem("Archived open", sprint).id, { archivedAt: core.nowIso() });
    core.deleteItem(makeItem("Deleted", sprint).id);
    makeItem("In no cycle", null);
    expect(list()).toMatchObject([
      { totalItems: 5, completedItems: 2, inProgressItems: 1, percentComplete: 40 },
    ]);
  });

  it("come in the order in which they need someone", () => {
    makeCycle("Long over", "2026-11-02", "2026-11-15");
    makeCycle("Just over", "2026-11-30", "2026-12-06");
    makeCycle("Next year", "2027-01-04", "2027-01-17");
    makeCycle("Next week", "2026-12-21", "2026-12-27");
    makeCycle("This month", "2026-12-07", "2026-12-31");
    makeCycle("Quarter", "2026-10-01", "2026-12-31");
    makeItem("Left over", makeCycle("Left open", "2026-11-16", "2026-11-29"));
    expect(Object.keys(states())).toEqual([
      "Left open",
      "Quarter",
      "This month",
      "Next week",
      "Next year",
      "Just over",
      "Long over",
    ]);
  });

  describe("when they are finished", () => {
    let sprint: Cycle;
    let next: Cycle;

    beforeEach(() => {
      sprint = makeCycle("Sprint 12", "2026-12-07", "2026-12-20");
      next = makeCycle("Sprint 13", "2026-12-21", "2027-01-03");
      makeItem("Open", sprint);
      makeItem("Started", sprint, "in_progress");
      makeItem("Done", sprint, "done");
      makeItem("Canceled", sprint, "canceled");
    });

    it("move what is still open to the next one, and one undo takes that back", () => {
      const result = core.finishCycle(sprint.id, { moveOpenItemsTo: next.id });
      expect(result).toMatchObject({ cycle: { status: "completed" }, movedItems: 2 });
      expect(itemsIn(next)).toEqual(["Open", "Started"]);
      expect(itemsIn(sprint)).toEqual(["Canceled", "Done"]);
      // Although its time is not up
      expect(states()).toEqual({ "Sprint 13": "upcoming", "Sprint 12": "completed" });

      core.undoBatch(result.batchId);
      expect(itemsIn(next)).toEqual([]);
      expect(itemsIn(sprint)).toEqual(["Canceled", "Done", "Open", "Started"]);
      expect(states()).toEqual({ "Sprint 12": "active", "Sprint 13": "upcoming" });

      core.redoBatch(result.batchId);
      expect(itemsIn(next)).toEqual(["Open", "Started"]);
    });

    it("take what is still open out, or leave it in", () => {
      expect(core.finishCycle(next.id, {}).movedItems).toBe(0);
      expect(core.finishCycle(sprint.id, { moveOpenItemsTo: null }).movedItems).toBe(2);
      expect(itemsIn(null)).toEqual(["Open", "Started"]);

      const old = makeCycle("Old", "2026-11-02", "2026-11-15");
      makeItem("Never mind", old);
      core.finishCycle(old.id, {});
      expect(itemsIn(old)).toEqual(["Never mind"]);
      // Someone has decided, so nobody is asked again
      expect(states()).toMatchObject({ Old: "completed" });
    });

    it("don't move items to a cycle that is over or somewhere else, and then change nothing", () => {
      const over = makeCycle("Sprint 11", "2026-11-23", "2026-12-06");
      const other = core.createSpace({ name: "Garden", template: "project" }).space;
      const elsewhere = core.createCycle({
        spaceId: other.id,
        name: "Spring",
        startDate: "2026-12-14",
        endDate: "2026-12-27",
      });
      for (const { id, name } of [over, elsewhere, sprint]) {
        expect(() => core.finishCycle(sprint.id, { moveOpenItemsTo: id })).toThrow(
          `Items can't move to "${name}"`,
        );
      }
      expect(() => core.finishCycle(sprint.id, { moveOpenItemsTo: "gone" })).toThrow("not found");
      expect(states()).toMatchObject({ "Sprint 12": "active" });
      expect(itemsIn(sprint)).toHaveLength(4);
    });

    it("refuses to finish an already-completed cycle so its snapshot is never overwritten", () => {
      const first = core.finishCycle(sprint.id, { moveOpenItemsTo: next.id });
      const originalSummary = first.cycle.finishedSummary;
      expect(originalSummary).toMatchObject({
        totalItems: 3,
        completedItems: 1,
        canceledItems: 1,
        movedItems: 2,
        movedToCycleId: next.id,
        movedToCycleName: next.name,
      });

      const eventsBefore = core.listEvents().length;
      expect(() => core.finishCycle(sprint.id, {})).toThrowError(
        expect.objectContaining({
          code: "CONFLICT",
          message: 'Cycle "Sprint 12" is already finished.',
        }),
      );
      expect(() => core.finishCycle(sprint.id, { moveOpenItemsTo: null })).toThrowError(
        expect.objectContaining({
          code: "CONFLICT",
          message: 'Cycle "Sprint 12" is already finished.',
        }),
      );

      // Snapshot and event log remain completely untouched
      expect(core.getCycle(sprint.id)?.finishedSummary).toEqual(originalSummary);
      expect(core.listEvents()).toHaveLength(eventsBefore);

      // Reopening the cycle explicitly allows finishing it again
      core.updateCycle(sprint.id, { status: "active" });
      const refinalized = core.finishCycle(sprint.id, {});
      expect(refinalized.cycle.status).toBe("completed");
      expect(refinalized.movedItems).toBe(0);
    });
  });

  it("go on when a finished one gets a later end", () => {
    const { id } = makeCycle("Sprint 12", "2026-12-07", "2026-12-20");
    core.finishCycle(id, {});
    core.updateCycle(id, { name: "Sprint twelve", endDate: "2026-12-20" });
    expect(states()).toEqual({ "Sprint twelve": "completed" });
    core.updateCycle(id, { endDate: "2026-12-12" });
    expect(states()).toEqual({ "Sprint twelve": "completed" });
    core.updateCycle(id, { endDate: "2026-12-23" });
    expect(states()).toEqual({ "Sprint twelve": "active" });
  });

  it("don't end before they start, and only take days that exist", () => {
    expect(() => makeCycle("Backwards", "2026-12-14", "2026-12-13")).toThrow("end before it");
    expect(() => makeCycle("Never", "2026-02-30", "2026-12-13")).toThrow('"2026-02-30" is not');
    const { id } = makeCycle("One day", "2026-12-14", "2026-12-14");
    expect(() => core.updateCycle(id, { startDate: "2026-12-15" })).toThrow("end before it");
    expect(core.updateCycle(id, { endDate: "2026-12-15" }).endDate).toBe("2026-12-15");
  });

  it("leave their items in the Space when they are deleted, also by an undo", () => {
    const sprint = makeCycle("Sprint 12", "2026-12-07", "2026-12-20");
    const created = core.listEvents().find(({ action }) => action === "cycle.created");
    makeItem("Write the text", sprint);
    const { batchId } = core.deleteCycle(sprint.id);
    expect(itemsIn(null)).toEqual(["Write the text"]);
    core.undoBatch(batchId);
    expect(itemsIn(sprint)).toEqual(["Write the text"]);

    core.undoEvent(created?.id ?? "");
    expect(list()).toEqual([]);
    expect(itemsIn(null)).toEqual(["Write the text"]);
  });

  it("show together for every Space that uses them, without the finished ones", () => {
    const garden = core.createSpace({ name: "Garden", template: "project" }).space;
    const family = core.createSpace({ name: "Family", template: "project" }).space;
    for (const [id, name] of [
      [garden.id, "Spring"],
      [family.id, "Summer"],
    ] as const) {
      core.createCycle({ spaceId: id, name, startDate: "2026-12-14", endDate: "2026-12-27" });
    }
    makeItem("Left over", makeCycle("Sprint 11", "2026-11-23", "2026-12-06"));
    makeCycle("Sprint 10", "2026-11-09", "2026-11-22");
    core.setModuleConfig("cycles", { spaceId: family.id, enabled: false });

    const names = (options?: Parameters<typeof core.listCycles>[0]) =>
      core.listCycles(options).map((cycle) => cycle.name);
    expect(names()).toEqual(["Sprint 11", "Spring"]);
    expect(names({ includeCompleted: true })).toEqual(["Sprint 11", "Spring", "Sprint 10"]);
    expect(names({ spaceId: garden.id })).toEqual(["Spring"]);
    expect(names({ dateKey: "2026-12-30" })).toEqual(["Sprint 11"]);
    expect(core.listCycles({ spaceId })).toMatchObject([
      { spaceName: "Website", spaceSlug: "website", status: "overdue", totalItems: 1 },
    ]);
    core.setModuleConfig("cycles", { globalMode: "disabled" });
    expect(names()).toEqual([]);
  });
});
