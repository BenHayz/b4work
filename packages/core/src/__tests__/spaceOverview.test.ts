import type { CreateItemInput, SpaceOverview } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const TODAY = "2026-12-22";
const AGENT = { actor: { type: "agent", id: "claude-code" } } as const;
const due = (dateKey: string) => `${dateKey}T23:59:59.000Z`;

describe("The overview of a Space", () => {
  let core: B4WorkCore;
  let spaceId: string;
  let now: string;
  let statusOf: (group: string) => string | undefined;

  beforeEach(() => {
    now = `${TODAY}T10:00:00`;
    core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
    const { space, statuses } = core.createSpace({
      name: "Garden",
      template: "project",
      repoPath: "/Users/alex/garden",
    });
    spaceId = space.id;
    statusOf = (group) => statuses.find((status) => status.group === group)?.id;
  });

  afterEach(() => core.close());

  const add = (title: string, input: Partial<CreateItemInput> = {}) =>
    core.createItem({ title, type: "task", spaceId, ...input });
  const finish = (id: string, options = {}) =>
    core.updateItem(id, { completedAt: new Date(now).toISOString() }, options);
  function overview(): SpaceOverview {
    const found = core.getSpaceOverview("garden");
    if (!found) throw new Error("No such Space");
    return found;
  }
  const titles = (items: readonly { title: string }[]) => items.map(({ title }) => title);

  it("counts what the list of the Space shows", () => {
    const soil = add("Order soil", { statusId: statusOf("in_progress") });
    add("Plant peas", { blockedByIds: [soil.id], dueAt: due("2026-12-20") });
    add("Fix the fence", { dueAt: due("2026-12-29") });
    add("Ask the neighbor", { waitingOn: "other", dueAt: due(TODAY) });
    add("Design the beds", { waitingOn: "agent" });
    add("New shed", { waitingOn: "date" });
    add("Compare prices", { parentId: soil.id, dueAt: due("2026-12-20") });
    finish(add("Rake the leaves", { dueAt: due("2026-12-20") }).id);
    add("Buy a goat", { statusId: statusOf("canceled") });
    core.updateItem(add("Old idea").id, { archivedAt: new Date(now).toISOString() });
    core.createItem({ title: "Elsewhere", type: "task" });

    expect(overview().open).toEqual({
      total: 6,
      overdue: 1,
      dueNext7Days: 2,
      blocked: 1,
      withAgents: 1,
      withOthers: 1,
      later: 1,
    });
    expect(core.getBootstrap().spaces[0]?.itemCount).toBe(6);
    expect(
      Object.fromEntries(overview().statuses.map(({ group, items }) => [group, items])),
    ).toEqual({ backlog: 0, todo: 5, in_progress: 1, done: 1, canceled: 1 });
  });

  it("starts with what is under way or due, and leaves out what waits", () => {
    const base = add("Low", { priority: "low" });
    add("Next month", { priority: "urgent", scheduledFor: "2027-01-20" });
    add("Next week", { scheduledFor: "2026-12-28" });
    add("High", { priority: "high" });
    add("Started", { statusId: statusOf("in_progress"), priority: "low" });
    add("Due tomorrow", { dueAt: due("2026-12-23"), scheduledFor: "2026-12-23" });
    add("Left from yesterday", { priority: "medium", scheduledFor: "2026-12-21" });
    add("Needs me", { priority: "urgent", waitingOn: "me" });
    add("With an agent", { priority: "urgent", waitingOn: "agent" });
    add("Blocked", { priority: "urgent", blockedByIds: [base.id] });
    add("Subtask", { priority: "urgent", parentId: base.id });

    const { upNext, needsMe, activeBlockingCounts, subtaskCounts } = overview();
    expect(titles(upNext)).toEqual([
      "Left from yesterday",
      "Started",
      "Due tomorrow",
      "High",
      "Low",
      "Next month",
    ]);
    expect(titles(needsMe)).toEqual(["Needs me"]);
    expect(activeBlockingCounts).toEqual({ [base.id]: 1 });
    expect(subtaskCounts).toEqual({ [base.id]: { total: 1, completed: 0 } });
  });

  it("tells what got done in the last 7 days, by whom, and how long someone focused", () => {
    now = "2026-12-15T23:30:00";
    finish(add("Too long ago").id);
    now = "2026-12-16T00:30:00";
    const first = add("First thing on Wednesday");
    finish(first.id);
    core.logManualFocusSession({ spaceId, actualMinutes: 25, dateKey: "2026-12-16" });
    core.logManualFocusSession({ spaceId, actualMinutes: 25, dateKey: "2026-12-15" });
    now = "2026-12-20T12:00:00";
    const archived = add("Archived since");
    finish(archived.id);
    core.updateItem(archived.id, { archivedAt: new Date(now).toISOString() });
    now = `${TODAY}T09:00:00`;
    finish(add("Done by an agent").id, AGENT);
    finish(core.createItem({ title: "Elsewhere", type: "task" }).id);

    const { total, doneItems } = overview().last7Days;
    expect(total).toEqual({
      itemsDone: 3,
      itemsDoneByAgents: 1,
      focusMinutes: 25,
      focusSessions: 1,
    });
    expect(doneItems.map(({ title, dateKey, agentId }) => [title, dateKey, agentId])).toEqual([
      ["Done by an agent", TODAY, "claude-code"],
      ["Archived since", "2026-12-20", null],
      ["First thing on Wednesday", "2026-12-16", null],
    ]);
  });

  it("has nothing of the modules that are off", () => {
    core.updateSpace(spaceId, { settings: { agentInstructions: "Measure twice." } });
    core.createPage({ spaceId, title: "Plan of the beds", contentMd: "" });
    core.createCycle({ spaceId, name: "Winter", startDate: TODAY, endDate: "2027-01-10" });
    core.logManualFocusSession({ spaceId, actualMinutes: 25 });
    finish(add("Order seeds").id, AGENT);
    add("Water the seedlings", { waitingOn: "agent", waitingNote: "Twice a week" });
    const on = overview();
    expect(on.agentInstructions).toBe("Measure twice.");
    expect(titles(on.pages)).toEqual(["Plan of the beds"]);
    expect(on.cycles.map(({ cycle }) => cycle.name)).toEqual(["Winter"]);
    expect(on.upNext).toEqual([]);

    for (const id of ["pages", "cycles", "agents", "today"] as const) {
      core.setModuleConfig(id, { globalMode: "disabled" });
    }
    const off = overview();
    expect(off).toMatchObject({ agentInstructions: null, pages: [], cycles: [], habits: [] });
    expect(off.open.withAgents).toBe(0);
    expect(off.last7Days).toMatchObject({
      total: { itemsDone: 1, itemsDoneByAgents: 0, focusMinutes: 0 },
      doneItems: [{ title: "Order seeds", agentId: null }],
    });
    // Nobody would find out that this one waits for an agent
    expect(off.upNext).toMatchObject([
      { title: "Water the seedlings", waitingOn: null, waitingNote: null },
    ]);
  });

  it("says that there is a repository, but not where", () => {
    expect(overview()).toMatchObject({ hasRepo: true, space: { repoPath: null } });
    expect(JSON.stringify(overview())).not.toContain("/Users/alex");
    expect(core.getSpaceOverview("nowhere")).toBeNull();
  });
});
