import type { StatusGroup } from "@b4work/contracts";
import {
  matchesItemFilter,
  resolveItemFilterToListQuery,
  type UnifiedItemFilter,
} from "@b4work/contracts/itemFilters";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const TODAY = "2026-12-22"; // Tuesday; week is Mon 2026-12-21 .. Sun 2026-12-27

describe("Everyday filters parity & upgrades (#98)", () => {
  const systemTimeZone = process.env.TZ;
  let core: B4WorkCore;
  let now: string;

  beforeEach(() => {
    process.env.TZ = "America/New_York";
    now = `${TODAY}T12:00:00`;
    core = new B4WorkCore(":memory:", { clock: () => new Date(now) });
  });

  afterEach(() => {
    core.close();
    if (systemTimeZone === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = systemTimeZone;
  });

  it("returns the exact same items from SQLite (listItems) and browser (matchesItemFilter)", () => {
    const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
    const garden = core.createSpace({ name: "Garden", template: "project" });
    const statusOf = (space: typeof kitchen, group: StatusGroup) => {
      const found = space.statuses.find((s) => s.group === group);
      if (!found) throw new Error(`Missing status ${group}`);
      return found.id;
    };

    const bugLabel = core.createLabel({ spaceId: null, name: "Phone" });
    const homeLabel = core.createLabel({ spaceId: kitchen.space.id, name: "Tile" });

    // Create a rich dataset covering every filter boundary
    now = "2026-11-10T12:00:00"; // > 30 days ago (stale)
    const staleBacklog = core.createItem({
      spaceId: kitchen.space.id,
      title: "Stale backlog",
      statusId: statusOf(kitchen, "backlog"),
      priority: "low",
      estimatedMinutes: 15,
    });

    now = "2026-12-01T12:00:00"; // In the last 30 days (not last 7 days)
    const oldAdded = core.createItem({
      spaceId: garden.space.id,
      title: "Old added",
      statusId: statusOf(garden, "todo"),
      priority: "medium",
      labelIds: [bugLabel.id],
      scheduledFor: "2026-12-21", // Monday of this week (today_or_before + this_week)
      dueAt: "2026-12-21T23:59:59.000Z", // Overdue
      estimatedMinutes: 45,
    });

    now = "2026-12-18T12:00:00"; // In the last 7 days (Dec 16..22)
    const startedQuick = core.createItem({
      spaceId: kitchen.space.id,
      title: "Started quick",
      statusId: statusOf(kitchen, "in_progress"),
      priority: "high",
      labelIds: [homeLabel.id],
      scheduledFor: TODAY, // today_or_before + this_week
      dueAt: "2026-12-28T23:59:59.000Z", // Exact 7th day (today + 6) -> IN next_7d!
      estimatedMinutes: 10,
      waitingOn: "other",
    });

    const day8Due = core.createItem({
      spaceId: kitchen.space.id,
      title: "Due on day 8",
      statusId: statusOf(kitchen, "todo"),
      priority: "urgent",
      scheduledFor: "2026-12-27", // Sunday of this week
      dueAt: "2026-12-29T23:59:59.000Z", // Day 8 (today + 7) -> NOT in next_7d, IN next_30d!
      estimatedMinutes: 90,
      blockedByIds: [startedQuick.id],
    });

    const day30Due = core.createItem({
      spaceId: garden.space.id,
      title: "Due on day 30",
      statusId: statusOf(garden, "todo"),
      scheduledFor: "2026-12-28", // Next Monday -> after_this_week
      dueAt: "2027-01-20T23:59:59.000Z", // today + 29 -> IN next_30d
    });

    const day31Due = core.createItem({
      spaceId: garden.space.id,
      title: "Due on day 31",
      statusId: statusOf(garden, "todo"),
      dueAt: "2027-01-21T23:59:59.000Z", // today + 30 -> NOT in next_30d, IN has_due
      estimatedMinutes: 60,
    });

    now = `${TODAY}T10:00:00`; // Today
    const dueTodayNoSpace = core.createItem({
      spaceId: null,
      title: "Loose today",
      dueAt: `${TODAY}T23:59:59.000Z`,
      estimatedMinutes: 15,
    });

    const doneRecently = core.createItem({
      spaceId: kitchen.space.id,
      title: "Finished today",
      statusId: statusOf(kitchen, "todo"),
      labelIds: [bugLabel.id],
    });
    core.updateItem(doneRecently.id, { completedAt: new Date(`${TODAY}T11:00:00`).toISOString() });

    now = "2026-12-16T11:00:00"; // Exact 7th day back (Dec 16..22)
    const done7d = core.createItem({
      spaceId: null,
      title: "Loose finished 7d ago",
    });
    core.updateItem(done7d.id, { completedAt: new Date("2026-12-16T11:30:00").toISOString() });

    now = `${TODAY}T12:00:00`;
    const canceledItem = core.createItem({
      spaceId: kitchen.space.id,
      title: "Canceled task",
      statusId: statusOf(kitchen, "canceled"),
    });

    // Build browser-side lookup tables
    const allItems = core.listItems({ includeCompleted: true });
    const allStatuses = core.listSpacesWithMeta().flatMap((s) => s.statuses);
    const statusGroupById = new Map(allStatuses.map((s) => [s.id, s.group]));
    const closedStatusIds = new Set(
      allStatuses.filter((s) => s.group === "done" || s.group === "canceled").map((s) => s.id),
    );
    const activeBlockerCounts = core.getActiveBlockerCounts(allItems.map((i) => i.id));

    const checkParity = (name: string, filter: UnifiedItemFilter, expectedIds?: string[]) => {
      const query = resolveItemFilterToListQuery(filter, TODAY, { closedStatusIds });
      const sqlIds = core
        .listItems(query)
        .map((i) => i.id)
        .sort();
      const browserIds = allItems
        .filter((item) =>
          matchesItemFilter(item, filter, {
            todayKey: TODAY,
            statusGroupById,
            closedStatusIds,
            activeBlockerCounts,
          }),
        )
        .map((i) => i.id)
        .sort();
      expect(browserIds, `Parity mismatch for "${name}"`).toEqual(sqlIds);
      if (expectedIds !== undefined) {
        expect(sqlIds, `Unexpected matches for "${name}"`).toEqual([...expectedIds].sort());
      }
    };

    // Status groups (How far it is), including No Space items as todo/done
    checkParity("in_progress only", { statusGroups: ["in_progress"] }, [startedQuick.id]);
    checkParity("backlog only", { statusGroups: ["backlog"] }, [staleBacklog.id]);
    checkParity(
      "done with includeCompleted=false still shows done items",
      { statusGroups: ["done"], includeCompleted: false },
      [doneRecently.id, done7d.id],
    );
    checkParity(
      "canceled with includeCompleted=false still shows canceled items",
      { statusGroups: ["canceled"], includeCompleted: false },
      [canceledItem.id],
    );
    checkParity(
      "closed Space statusId with includeCompleted=false still shows it",
      { statusIds: [statusOf(kitchen, "done")], includeCompleted: false },
      [doneRecently.id],
    );

    // Multi-Space including Personal Space
    checkParity(
      "Kitchen + Personal open",
      { spaceIds: [kitchen.space.id, dueTodayNoSpace.spaceId], includeCompleted: false },
      [staleBacklog.id, startedQuick.id, day8Due.id, dueTodayNoSpace.id],
    );

    // Labels & No label
    checkParity("No label only", { noLabel: true, includeCompleted: false }, [
      staleBacklog.id,
      day8Due.id,
      day30Due.id,
      day31Due.id,
      dueTodayNoSpace.id,
    ]);
    checkParity(
      "Phone OR No label",
      { labelIds: [bugLabel.id], noLabel: true, includeCompleted: false },
      [staleBacklog.id, oldAdded.id, day8Due.id, day30Due.id, day31Due.id, dueTodayNoSpace.id],
    );

    // Planned windows
    checkParity("Planned: No day", { planned: ["none"], includeCompleted: false }, [
      staleBacklog.id,
      day31Due.id,
      dueTodayNoSpace.id,
    ]);
    checkParity(
      "Planned: Today or before",
      { planned: ["today_or_before"], includeCompleted: false },
      [oldAdded.id, startedQuick.id],
    );
    checkParity("Planned: This week", { planned: ["this_week"], includeCompleted: false }, [
      oldAdded.id,
      startedQuick.id,
      day8Due.id,
    ]);
    checkParity(
      "Planned: After this week",
      { planned: ["after_this_week"], includeCompleted: false },
      [day30Due.id],
    );
    checkParity(
      "Planned multi: No day OR After this week",
      { planned: ["none", "after_this_week"], includeCompleted: false },
      [staleBacklog.id, day30Due.id, day31Due.id, dueTodayNoSpace.id],
    );

    // Due windows: exact 7-day & 30-day boundaries + multi-select
    checkParity("Due: Overdue", { dueWindows: ["overdue"], includeCompleted: true }, [oldAdded.id]);
    checkParity("Due: Today", { dueWindows: ["today"], includeCompleted: true }, [
      dueTodayNoSpace.id,
    ]);
    checkParity(
      "Due: In the next 7 days (exact Dec 22..28, excludes Dec 29)",
      { dueWindows: ["next_7d"], includeCompleted: true },
      [dueTodayNoSpace.id, startedQuick.id],
    );
    checkParity(
      "Due: In the next 30 days (exact Dec 22..Jan 20, excludes Jan 21)",
      { dueWindows: ["next_30d"], includeCompleted: true },
      [dueTodayNoSpace.id, startedQuick.id, day8Due.id, day30Due.id],
    );
    checkParity(
      "Due multi: Overdue OR In the next 7 days",
      { dueWindows: ["overdue", "next_7d"], includeCompleted: true },
      [oldAdded.id, dueTodayNoSpace.id, startedQuick.id],
    );
    checkParity("Due: Has a due date", { dueWindows: ["has_due"], includeCompleted: false }, [
      oldAdded.id,
      dueTodayNoSpace.id,
      startedQuick.id,
      day8Due.id,
      day30Due.id,
      day31Due.id,
    ]);
    checkParity("Due: Has none", { dueWindows: ["none"], includeCompleted: false }, [
      staleBacklog.id,
    ]);

    // Estimates
    checkParity(
      "Estimate: Up to 15 minutes",
      { estimates: ["up_to_15m"], includeCompleted: false },
      [staleBacklog.id, startedQuick.id, dueTodayNoSpace.id],
    );
    checkParity("Estimate: Up to an hour", { estimates: ["up_to_60m"], includeCompleted: false }, [
      staleBacklog.id,
      oldAdded.id,
      startedQuick.id,
      day31Due.id,
      dueTodayNoSpace.id,
    ]);
    checkParity("Estimate: None", { estimates: ["none"], includeCompleted: false }, [day30Due.id]);
    checkParity(
      "Estimate multi: Up to 15m OR None",
      { estimates: ["up_to_15m", "none"], includeCompleted: false },
      [staleBacklog.id, startedQuick.id, day30Due.id, dueTodayNoSpace.id],
    );

    // Added / Changed / Finished windows
    checkParity("Added: Today", { createdWindow: "today", includeCompleted: false }, [
      dueTodayNoSpace.id,
    ]);
    checkParity(
      "Added: In the last 7 days",
      { createdWindow: "last_7d", includeCompleted: false },
      [startedQuick.id, day8Due.id, day30Due.id, day31Due.id, dueTodayNoSpace.id],
    );
    checkParity(
      "Added: In the last 30 days",
      { createdWindow: "last_30d", includeCompleted: false },
      [oldAdded.id, startedQuick.id, day8Due.id, day30Due.id, day31Due.id, dueTodayNoSpace.id],
    );
    checkParity(
      "Changed: Not changed for 30 days",
      { updatedWindow: "not_30d", includeCompleted: false },
      [staleBacklog.id],
    );
    checkParity(
      "Finished: Today with includeCompleted=false still shows finished",
      { completedWindow: "today", includeCompleted: false },
      [doneRecently.id],
    );
    checkParity(
      "Finished: In the last 7 days with includeCompleted=false",
      { completedWindow: "last_7d", includeCompleted: false },
      [doneRecently.id, done7d.id],
    );

    // Blocked
    checkParity("Only blocked", { blockedState: "blocked", includeCompleted: true }, [day8Due.id]);
    checkParity("Without blocked", { blockedState: "unblocked", includeCompleted: false }, [
      staleBacklog.id,
      oldAdded.id,
      startedQuick.id,
      day30Due.id,
      day31Due.id,
      dueTodayNoSpace.id,
    ]);

    // Built-in views: Started and No day yet
    const startedRun = core.runSmartView("builtin:started", { dateKey: TODAY });
    expect(startedRun.items.map((i) => i.id)).toEqual([startedQuick.id]);
    const noDayRun = core.runSmartView("builtin:no_day", { dateKey: TODAY });
    expect(noDayRun.items.map((i) => i.id).sort()).toEqual(
      [staleBacklog.id, day31Due.id, dueTodayNoSpace.id].sort(),
    );
  });

  it("upgrades pre-#98 Smart Views and Space saved views on read and undoes pre-#98 events cleanly", () => {
    const { space } = core.createSpace({ name: "Shop", template: "project" });
    const phone = core.createLabel({ spaceId: space.id, name: "Phone" });

    // Seed a legacy pre-#98 Smart View directly in app_state + its legacy creation/update event
    const legacySvId = "legacy-sv-1";
    const legacyBefore = {
      id: legacySvId,
      name: "Old calls",
      icon: "filter",
      color: "#6366f1",
      filter: {
        spaceId: space.id,
        labelId: phone.id,
        waitingOn: "other",
        dueWindow: "next_7d",
        blockedState: "all",
        includeCompleted: false,
      },
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:00:00.000Z",
    };
    const legacyAfter = {
      ...legacyBefore,
      name: "Shop calls",
      updatedAt: "2026-12-12T10:00:00.000Z",
    };
    core.conn.db
      .prepare("INSERT OR REPLACE INTO app_state (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run("smart_views", JSON.stringify([legacyAfter]), "2026-12-12T10:00:00.000Z");

    // Read upgrades legacy fields to canonical multi-value arrays + defaults
    const upgraded = core.getSmartView(legacySvId);
    expect(upgraded?.filter).toMatchObject({
      spaceIds: [space.id],
      labelIds: [phone.id],
      waitingOn: ["other"],
      dueWindows: ["next_7d"],
      noLabel: false,
      planned: [],
      estimates: [],
    });
    expect(upgraded?.groupBy).toBe("none");
    expect(upgraded?.sortBy).toBeNull();

    // Insert a pre-#98 smart_view.updated event (still storing legacy filter keys) and undo it!
    core.conn.db
      .prepare(
        `INSERT INTO event_log
          (id, batch_id, actor_type, actor_id, action, entity_type, entity_id, summary, patch_before_json, patch_after_json, schema_version, created_at)
         VALUES (?, ?, 'user', 'local', 'smart_view.updated', 'smart_view', ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        "ev-legacy-sv-update",
        "batch-legacy-sv",
        legacySvId,
        'Updated view "Shop calls"',
        JSON.stringify(legacyBefore),
        JSON.stringify(legacyAfter),
        "2026-12-12T10:00:00.000Z",
      );

    core.undoEvent("ev-legacy-sv-update");
    expect(core.getSmartView(legacySvId)?.name).toBe("Old calls");
    expect(core.getSmartView(legacySvId)?.filter.dueWindows).toEqual(["next_7d"]);

    // Saved view persists per-view groupBy / sortBy / sortDir and undoes cleanly
    const updatedOrder = core.updateSmartView(legacySvId, {
      groupBy: "due",
      sortBy: "priority",
      sortDir: "desc",
    });
    expect(updatedOrder).toMatchObject({ groupBy: "due", sortBy: "priority", sortDir: "desc" });
    core.undoLatestUserAction();
    expect(core.getSmartView(legacySvId)).toMatchObject({
      groupBy: "none",
      sortBy: null,
      sortDir: "asc",
    });

    // Legacy Space savedViews with dueWindow: "overdue" upgrades on read and undoes pre-#98 event cleanly
    const legacySavedView = {
      id: "legacy-space-view",
      name: "Late",
      filterText: "",
      statusIds: [],
      priorities: [],
      waitingOn: [],
      labelIds: [phone.id],
      dueWindow: "overdue",
      blockedState: "all",
      showCompleted: false,
      sortKey: "dueAt",
      sortAsc: true,
    };
    const nextSettingsJson = JSON.stringify({ savedViews: [legacySavedView] });
    core.conn.db
      .prepare("UPDATE spaces SET settings_json = ? WHERE id = ?")
      .run(nextSettingsJson, space.id);
    expect(core.getSpace(space.id)?.settings.savedViews).toMatchObject([
      { id: "legacy-space-view", dueWindows: ["overdue"], noLabel: false },
    ]);

    core.conn.db
      .prepare(
        `INSERT INTO event_log
          (id, batch_id, actor_type, actor_id, action, entity_type, entity_id, summary, patch_before_json, patch_after_json, schema_version, created_at)
         VALUES (?, ?, 'user', 'local', 'space.updated', 'space', ?, ?, ?, ?, 1, ?)`,
      )
      .run(
        "ev-legacy-space-sv",
        "batch-legacy-space",
        space.id,
        'Saved view "Late"',
        JSON.stringify({ settings: { savedViews: null } }),
        JSON.stringify({ settings: { savedViews: [legacySavedView] } }),
        "2026-12-12T11:00:00.000Z",
      );
    core.undoEvent("ev-legacy-space-sv");
    expect(core.getSpace(space.id)?.settings.savedViews).toBeUndefined();
  });

  it("supports everyday search filters and keeps is:done separate from canceled items", () => {
    const kitchen = core.createSpace({ name: "Kitchen", template: "project" });
    const inProgId = kitchen.statuses.find((s) => s.group === "in_progress")?.id;
    const canceledId = kitchen.statuses.find((s) => s.group === "canceled")?.id;
    const lbl = core.createLabel({ spaceId: null, name: "Phone" });

    now = "2026-11-01T10:00:00";
    const stale = core.createItem({
      spaceId: kitchen.space.id,
      title: "Stale paint",
      estimatedMinutes: 10,
    });

    now = `${TODAY}T10:00:00`;
    const started = core.createItem({
      spaceId: kitchen.space.id,
      title: "Active paint",
      statusId: inProgId,
      labelIds: [lbl.id],
      dueAt: "2026-12-25T23:59:59.000Z",
      estimatedMinutes: 15,
    });
    const done = core.createItem({
      spaceId: kitchen.space.id,
      title: "Done paint",
    });
    core.updateItem(done.id, { completedAt: new Date(`${TODAY}T11:00:00`).toISOString() });
    const canceled = core.createItem({
      spaceId: kitchen.space.id,
      title: "Canceled paint",
      statusId: canceledId,
    });

    const ids = (res: ReturnType<B4WorkCore["search"]>) => res.map((r) => r.id).sort();

    // is:done returns completed items and NEVER canceled items!
    expect(ids(core.search("", { status: "done" }))).toEqual([done.id]);
    expect(ids(core.search("", { statusGroups: ["canceled"] }))).toEqual([canceled.id]);
    expect(ids(core.search("", { statusGroups: ["in_progress"] }))).toEqual([started.id]);
    expect(ids(core.search("", { estimates: ["up_to_15m"], status: "open" }))).toEqual(
      [stale.id, started.id].sort(),
    );
    expect(ids(core.search("", { dueWindows: ["next_7d"], dateKey: TODAY }))).toEqual([started.id]);
    expect(ids(core.search("", { updatedWindow: "not_30d", dateKey: TODAY }))).toEqual([stale.id]);
    expect(ids(core.search("", { completedWindow: "today", dateKey: TODAY }))).toEqual([done.id]);
    expect(ids(core.search("", { noLabel: true, status: "open" }))).toEqual([stale.id]);
  });
});
