import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Filtering items", () => {
  let core: B4WorkCore;
  let spaceId: string;
  let status: Record<string, string>;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    const { space, statuses } = core.createSpace({ name: "Garden", template: "project" });
    spaceId = space.id;
    status = Object.fromEntries(statuses.map((st) => [st.group, st.id]));
  });

  afterEach(() => core.close());

  function titles(filter: Parameters<B4WorkCore["listItems"]>[0]): string[] {
    const items = core.listItems({ spaceId, ...filter }).map((i) => i.title);
    expect(core.countItems({ spaceId, ...filter })).toBe(items.length);
    return items;
  }

  it("asks for any of several statuses, priorities, labels, or people", () => {
    const spring = core.createLabel({ spaceId, name: "Spring" });
    const tools = core.createLabel({ spaceId, name: "Tools" });
    core.createItem({
      spaceId,
      title: "Sow peas",
      statusId: status.todo,
      priority: "high",
      waitingOn: "me",
      labelIds: [spring.id],
    });
    core.createItem({
      spaceId,
      title: "Fix the hose",
      statusId: status.in_progress,
      priority: "urgent",
      waitingOn: "other",
      labelIds: [tools.id, spring.id],
    });
    core.createItem({ spaceId, title: "Prune the roses", statusId: status.backlog });

    const both = ["Fix the hose", "Sow peas"];
    const twoStatuses = [status.todo ?? "", status.in_progress ?? ""];
    expect(titles({ statusId: twoStatuses }).sort()).toEqual(both);
    expect(titles({ priority: ["high", "urgent"] }).sort()).toEqual(both);
    expect(titles({ labelId: [spring.id, tools.id] }).sort()).toEqual(both);
    expect(titles({ waitingOn: ["me", "other"] }).sort()).toEqual(both);
    expect(titles({ waitingOn: ["me", "none"] }).sort()).toEqual(["Prune the roses", "Sow peas"]);
    expect(titles({ waitingOn: "any" }).sort()).toEqual(both);
    expect(titles({ statusId: twoStatuses, priority: "high" })).toEqual(["Sow peas"]);
    expect(titles({ labelId: tools.id })).toEqual(["Fix the hose"]);
  });

  it("finds text in titles whatever the case, also outside A to Z", () => {
    core.createItem({ spaceId, title: "Order Übertöpfe" });
    core.createItem({ spaceId, title: "Water 100% of the plants" });

    expect(titles({ titleContains: "übert" })).toEqual(["Order Übertöpfe"]);
    expect(titles({ titleContains: "0% OF" })).toEqual(["Water 100% of the plants"]);
    expect(titles({ titleContains: "%" })).toEqual(["Water 100% of the plants"]);
    expect(titles({ titleContains: "  " })).toHaveLength(2);
  });

  it("finds what was done between two days, as days go here", () => {
    const finish = (title: string, at: Date) =>
      core.updateItem(core.createItem({ spaceId, title }).id, { completedAt: at.toISOString() });
    finish("Rake leaves", new Date(2026, 11, 18, 23, 59));
    finish("Plant tulips", new Date(2026, 11, 19, 0, 0));
    finish("Clean the shed", new Date(2026, 11, 20, 23, 59));
    finish("Mend the fence", new Date(2026, 11, 21, 0, 0));
    core.createItem({ spaceId, title: "Sow peas" });

    const [from, to] = ["2026-12-19", "2026-12-20"];
    expect(titles({ completedFrom: from, completedTo: to, openFirst: true })).toEqual([
      "Clean the shed",
      "Plant tulips",
    ]);
    expect(titles({ completedFrom: from })).toHaveLength(3);
    expect(titles({ completedTo: to })).toHaveLength(3);
  });

  it("can put what is still to do first, and then the latest done", () => {
    const finish = (title: string, completedAt: string) =>
      core.updateItem(core.createItem({ spaceId, title }).id, { completedAt });
    finish("Rake leaves", "2026-12-01T09:00:00.000Z");
    core.createItem({ spaceId, title: "Build a shed", statusId: status.canceled });
    finish("Plant tulips", "2026-12-20T09:00:00.000Z");
    core.createItem({ spaceId, title: "Sow peas" });
    core.createItem({ spaceId, title: "Fix the hose" });

    const all = titles({ openFirst: true });
    expect(all.slice(0, 2).sort()).toEqual(["Fix the hose", "Sow peas"]);
    expect(all.slice(2)).toEqual(["Plant tulips", "Rake leaves", "Build a shed"]);
  });

  it("can put the most urgent first", () => {
    for (const priority of ["none", "low", "medium", "high", "urgent"] as const) {
      core.createItem({ spaceId, title: `Priority: ${priority}`, priority });
    }
    expect(titles({ urgentFirst: true })).toEqual([
      "Priority: urgent",
      "Priority: high",
      "Priority: medium",
      "Priority: low",
      "Priority: none",
    ]);
  });

  it("uses the dates and the missing plan of a Smart View, which only the API can set", () => {
    core.createItem({ spaceId, title: "File taxes", dueAt: "2027-04-15" });
    core.createItem({ spaceId, title: "Renew passport", dueAt: "2026-12-30" });
    core.createItem({
      spaceId,
      title: "Book a flight",
      dueAt: "2026-12-29",
      scheduledFor: "2026-12-23",
    });
    const view = core.createSmartView({
      name: "To plan this year",
      filter: {
        dueBefore: "2026-12-31",
        unscheduled: true,
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: false,
      },
    });
    const result = core.runSmartView(view.id);
    expect(result.items.map((i) => i.title)).toEqual(["Renew passport"]);
    expect(result.total).toBe(1);
  });

  it("sorts across all matching items by any table column, with missing dates last", () => {
    core.createItem({
      spaceId,
      title: "beta",
      statusId: status.done,
      priority: "low",
      waitingOn: "other",
      scheduledFor: "2026-12-25",
      dueAt: "2026-12-10T23:59:59.000Z",
    });
    core.createItem({
      spaceId,
      title: "Alpha",
      statusId: status.backlog,
      priority: "urgent",
      waitingOn: "me",
      scheduledFor: "2026-12-22",
      dueAt: "2026-12-01T23:59:59.000Z",
    });
    core.createItem({
      spaceId,
      title: "Gamma",
      statusId: status.todo,
      priority: "none",
      waitingOn: null,
      scheduledFor: null,
      dueAt: null,
    });

    expect(titles({ sortBy: "title", sortDir: "asc" })).toEqual(["Alpha", "beta", "Gamma"]);
    expect(titles({ sortBy: "title", sortDir: "desc" })).toEqual(["Gamma", "beta", "Alpha"]);
    expect(titles({ sortBy: "status", sortDir: "asc" })).toEqual(["Alpha", "Gamma", "beta"]);
    expect(titles({ sortBy: "status", sortDir: "desc" })).toEqual(["beta", "Gamma", "Alpha"]);
    expect(titles({ sortBy: "priority", sortDir: "asc" })).toEqual(["Alpha", "beta", "Gamma"]);
    expect(titles({ sortBy: "priority", sortDir: "desc" })).toEqual(["Gamma", "beta", "Alpha"]);
    expect(titles({ sortBy: "waitingOn", sortDir: "asc" })).toEqual(["Alpha", "beta", "Gamma"]);
    expect(titles({ sortBy: "waitingOn", sortDir: "desc" })).toEqual(["Gamma", "beta", "Alpha"]);
    expect(titles({ sortBy: "scheduledFor", sortDir: "asc" })).toEqual(["Alpha", "beta", "Gamma"]);
    expect(titles({ sortBy: "scheduledFor", sortDir: "desc" })).toEqual(["beta", "Alpha", "Gamma"]);
    expect(titles({ sortBy: "dueAt", sortDir: "asc" })).toEqual(["Alpha", "beta", "Gamma"]);
    expect(titles({ sortBy: "dueAt", sortDir: "desc" })).toEqual(["beta", "Alpha", "Gamma"]);

    // updatedAt ordering across distinct timestamps
    let now = new Date(2026, 11, 20, 9, 0);
    const clocked = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space } = clocked.createSpace({ name: "Clocked", template: "project" });
      clocked.createItem({ spaceId: space.id, title: "Oldest" });
      now = new Date(2026, 11, 21, 9, 0);
      clocked.createItem({ spaceId: space.id, title: "Middle" });
      now = new Date(2026, 11, 22, 9, 0);
      clocked.createItem({ spaceId: space.id, title: "Newest" });
      expect(
        clocked
          .listItems({ spaceId: space.id, sortBy: "updatedAt", sortDir: "asc" })
          .map((i) => i.title),
      ).toEqual(["Oldest", "Middle", "Newest"]);
      expect(
        clocked
          .listItems({ spaceId: space.id, sortBy: "updatedAt", sortDir: "desc" })
          .map((i) => i.title),
      ).toEqual(["Newest", "Middle", "Oldest"]);
    } finally {
      clocked.close();
    }

    // Paging respects the global sort order
    const first = core.listItems({ spaceId, sortBy: "dueAt", sortDir: "asc", limit: 1, offset: 0 });
    const second = core.listItems({
      spaceId,
      sortBy: "dueAt",
      sortDir: "asc",
      limit: 1,
      offset: 1,
    });
    expect([first[0]?.title, second[0]?.title]).toEqual(["Alpha", "beta"]);
  });

  it("counts matching items by status, priority, waitingOn, and schedule", () => {
    const timed = new B4WorkCore(":memory:", { clock: () => new Date(2026, 11, 22, 9, 0) });
    try {
      const { space, statuses } = timed.createSpace({ name: "Garden", template: "project" });
      const st = Object.fromEntries(statuses.map((s) => [s.group, s.id]));
      timed.createItem({
        spaceId: space.id,
        title: "Overdue task",
        statusId: st.todo,
        priority: "urgent",
        waitingOn: "me",
        scheduledFor: "2026-12-20",
      });
      timed.createItem({
        spaceId: space.id,
        title: "Today task",
        statusId: st.in_progress,
        priority: "high",
        waitingOn: "agent",
        scheduledFor: "2026-12-22",
      });
      timed.createItem({
        spaceId: space.id,
        title: "Tomorrow task",
        statusId: st.todo,
        priority: "high",
        scheduledFor: "2026-12-23",
      });
      timed.createItem({
        spaceId: space.id,
        title: "Upcoming task",
        statusId: st.backlog,
        priority: "low",
        scheduledFor: "2026-12-30",
      });
      const finished = timed.createItem({
        spaceId: space.id,
        title: "Done earlier",
        statusId: st.done,
        priority: "none",
        scheduledFor: "2026-12-18",
      });
      timed.updateItem(finished.id, { completedAt: "2026-12-19T09:00:00.000Z" });
      timed.createItem({
        spaceId: space.id,
        title: "Unscheduled",
        statusId: st.done,
        priority: "none",
      });

      const all = timed.countItemGroups({ spaceId: space.id, topLevelOnly: true });
      expect(all.total).toBe(6);
      expect(all.groupCounts.status).toEqual({
        [st.backlog as string]: 1,
        [st.todo as string]: 2,
        [st.in_progress as string]: 1,
        [st.done as string]: 2,
      });
      expect(all.groupCounts.priority).toEqual({ urgent: 1, high: 2, low: 1, done: 2 });
      expect(all.groupCounts.waitingOn).toEqual({ me: 1, agent: 1, none: 2, done: 2 });
      expect(all.groupCounts.schedule).toEqual({
        earlier: 1,
        today: 1,
        tomorrow: 1,
        upcoming: 1,
        done: 2,
      });

      const openOnly = timed.countItemGroups({
        spaceId: space.id,
        topLevelOnly: true,
        includeCompleted: false,
      });
      expect(openOnly.total).toBe(4);
      expect(openOnly.groupCounts.status[st.done as string]).toBeUndefined();

      // Explicit dateKey overrides server clock for schedule bucketing (e.g. timezone / midnight rollover)
      const nextDay = timed.countItemGroups(
        { spaceId: space.id, topLevelOnly: true },
        { dateKey: "2026-12-23" },
      );
      expect(nextDay.groupCounts.schedule).toEqual({
        earlier: 2, // 2026-12-20 and 2026-12-22 are now earlier
        today: 1, // 2026-12-23 is now today
        upcoming: 1, // 2026-12-30 stays upcoming
        done: 2,
      });
    } finally {
      timed.close();
    }
  });

  it("enforces per-Space Agents zero-trace across listItems, countItems, countItemGroups, runSmartView, and bootstrap", () => {
    const openSpace = core.createSpace({ name: "Open", template: "project" }).space;
    const closedSpace = core.createSpace({ name: "Private", template: "project" }).space;

    const openAgent = core.createItem({
      spaceId: openSpace.id,
      title: "Open agent task",
      priority: "high",
      waitingOn: "agent",
      waitingNote: "Working",
    });
    const closedAgent = core.createItem({
      spaceId: closedSpace.id,
      title: "Private agent task",
      priority: "high",
      waitingOn: "agent",
      waitingNote: "Secret note",
    });
    const closedHuman = core.createItem({
      spaceId: closedSpace.id,
      title: "Private human task",
      waitingOn: "me",
      waitingNote: "Check receipt",
    });
    const noSpaceAgent = core.createItem({
      spaceId: null,
      title: "Loose agent task",
      priority: "high",
      waitingOn: "agent",
      waitingNote: "Drafting",
    });

    // Global enabled + per-Space override disabled on closedSpace
    core.setModuleConfig("agents", { globalMode: "enabled" });
    core.setModuleConfig("agents", { spaceId: closedSpace.id, enabled: false });

    expect(
      core
        .listItems({ waitingOn: "agent" })
        .map((i) => i.id)
        .sort(),
    ).toEqual([openAgent.id, noSpaceAgent.id].sort());
    expect(core.countItems({ waitingOn: "agent" })).toBe(2);
    expect(
      core
        .runSmartView("builtin:with_agents")
        .items.map((i) => i.id)
        .sort(),
    ).toEqual([openAgent.id, noSpaceAgent.id].sort());
    expect(core.getBootstrap().counts.waitingOnAgents).toBe(2);

    // Closed Space items redact waitingOn='agent' while leaving waitingOn='me' intact
    const closedItems = core.listItems({ spaceId: closedSpace.id });
    expect(closedItems.find((i) => i.id === closedAgent.id)).toMatchObject({
      waitingOn: null,
      waitingNote: null,
    });
    expect(closedItems.find((i) => i.id === closedHuman.id)).toMatchObject({
      waitingOn: "me",
      waitingNote: "Check receipt",
    });
    expect(core.listItems({ spaceId: closedSpace.id, waitingOn: "any" }).map((i) => i.id)).toEqual([
      closedHuman.id,
    ]);
    expect(core.listItems({ spaceId: closedSpace.id, waitingOn: "none" }).map((i) => i.id)).toEqual(
      [closedAgent.id],
    );
    expect(core.countItemGroups({ spaceId: closedSpace.id }).groupCounts.waitingOn).toEqual({
      me: 1,
      none: 1,
    });

    // High priority Smart View redacts closedSpace item's waitingOn too
    const highView = core.runSmartView("builtin:high_priority");
    expect(highView.items.find((i) => i.id === closedAgent.id)).toMatchObject({
      waitingOn: null,
      waitingNote: null,
    });
    expect(highView.items.find((i) => i.id === openAgent.id)?.waitingOn).toBe("agent");

    // per_space mode with only openSpace enabled also excludes No Space
    core.setModuleConfig("agents", { globalMode: "per_space" });
    core.setModuleConfig("agents", { spaceId: openSpace.id, enabled: true });
    expect(core.listItems({ waitingOn: "agent" }).map((i) => i.id)).toEqual([openAgent.id]);
    expect(core.countItems({ waitingOn: "agent" })).toBe(1);
    expect(core.runSmartView("builtin:with_agents").items.map((i) => i.id)).toEqual([openAgent.id]);
    expect(core.getBootstrap().counts.waitingOnAgents).toBe(1);

    // Global disabled hides all waitingOn='agent' while preserving raw DB row on getItem
    core.setModuleConfig("agents", { globalMode: "disabled" });
    expect(core.listItems({ waitingOn: "agent" })).toEqual([]);
    expect(core.getBootstrap().counts.waitingOnAgents).toBe(0);
    expect(core.getItem(closedAgent.id)?.waitingOn).toBe("agent");
  });

  it("sorts runSmartView server-side across >200 items with explicit sortBy and sortDir overrides", () => {
    for (let i = 1; i <= 204; i += 1) {
      core.createItem({
        spaceId,
        title: `M-${String(i).padStart(3, "0")} Task`,
        priority: "high",
        dueAt: "2027-06-01T23:59:59.000Z",
      });
    }
    const beyond200 = core.createItem({
      spaceId,
      title: "AAA Earliest",
      priority: "high",
      dueAt: "2026-12-23T23:59:59.000Z",
    });

    const byDue = core.runSmartView("builtin:high_priority", {
      sortBy: "dueAt",
      sortDir: "asc",
      limit: 200,
      offset: 0,
    });
    expect(byDue.total).toBe(205);
    expect(byDue.hasMore).toBe(true);
    expect(byDue.items).toHaveLength(200);
    expect(byDue.items[0]?.id).toBe(beyond200.id);

    const byTitle = core.runSmartView("builtin:high_priority", {
      sortBy: "title",
      sortDir: "asc",
      limit: 10,
      offset: 0,
    });
    expect(byTitle.items[0]?.id).toBe(beyond200.id);

    const saved = core.createSmartView({
      name: "All high",
      filter: {
        priorities: ["high"],
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: false,
      },
      sortBy: "title",
      sortDir: "desc",
    });
    expect(core.runSmartView(saved.id, { limit: 5 }).items[0]?.title).toBe("M-204 Task");
    expect(
      core.runSmartView(saved.id, { sortBy: "title", sortDir: "asc", limit: 5 }).items[0]?.id,
    ).toBe(beyond200.id);
  });
});
