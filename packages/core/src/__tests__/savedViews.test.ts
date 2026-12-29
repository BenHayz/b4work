import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Saved views of a Space", () => {
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
    spaceId = core.createSpace({ name: "Garden", template: "project" }).space.id;
  });

  afterEach(() => core.close());

  const view = {
    id: "view-1",
    name: "Now",
    filterText: "",
    statusIds: [],
    priorities: ["high", "urgent"],
    waitingOn: ["none"],
    labelIds: ["label-1"],
    cycleIds: [],
    dueWindow: "next_7d",
    blockedState: "blocked",
    showCompleted: false,
    sortKey: "dueAt",
    sortAsc: false,
  };

  const newDefaults = {
    statusGroups: [],
    noLabel: false,
    projectIds: [],
    planned: [],
    estimates: [],
    createdWindow: "any",
    updatedWindow: "any",
    completedWindow: "any",
  };

  it("upgrades views from before a filter could have several values", () => {
    const old = {
      id: "view-0",
      name: "Urgent",
      filterText: "peas",
      statusFilter: "all",
      priorityFilter: "urgent",
      waitingFilter: "me",
      labelFilter: "label-1",
      sortKey: "priority",
      sortAsc: false,
    };
    const { dueWindow: _, blockedState: __, ...before } = view;
    const hiding = { ...before, id: "view-2", hideBlocked: true };
    core.conn.db
      .prepare("UPDATE spaces SET settings_json = ? WHERE id = ?")
      .run(JSON.stringify({ savedViews: [old, hiding, view, { name: "No id" }] }), spaceId);

    expect(core.getSpace(spaceId)?.settings.savedViews).toEqual([
      {
        id: "view-0",
        name: "Urgent",
        filterText: "peas",
        statusIds: [],
        ...newDefaults,
        priorities: ["urgent"],
        waitingOn: ["me"],
        labelIds: ["label-1"],
        cycleIds: [],
        dueWindows: [],
        blockedState: "all",
        showCompleted: true,
        sortKey: "priority",
        sortAsc: false,
      },
      { ...before, ...newDefaults, id: "view-2", dueWindows: [], blockedState: "unblocked" },
      { ...before, ...newDefaults, dueWindows: ["next_7d"], blockedState: "blocked" },
    ]);
  });

  it("refuses to save a view it couldn't read back", () => {
    const save = (saved: object) =>
      core.updateSpace(spaceId, { settings: { savedViews: [view, saved] } });

    expect(() => save({ ...view, id: "view-2", priorities: ["soon"] })).toThrow();
    expect(() => save({ ...view, id: "view-2", name: "" })).toThrow();
    expect(() => save({ ...view, id: "   ", name: "Blank id" })).toThrow();
    expect(() => save({ ...view, id: "view-1", name: "Duplicate id" })).toThrow();
    expect(() => save({ ...view, id: "view-2", name: "  now  " })).toThrow(/already a view “Now”/);
    expect(save({ id: "view-2", name: "Everything" }).settings.savedViews).toHaveLength(2);
    const tooMany = Array.from({ length: 21 }, (_, idx) => ({
      id: `v-${idx}`,
      name: `View ${idx}`,
    }));
    expect(() => core.updateSpace(spaceId, { settings: { savedViews: tooMany } })).toThrow();
  });

  it("normalizes falsy savedViews on read and undoes pre-upgrade space.updated events", () => {
    core.conn.db
      .prepare("UPDATE spaces SET settings_json = ? WHERE id = ?")
      .run(JSON.stringify({ savedViews: null }), spaceId);
    expect(core.getSpace(spaceId)?.settings.savedViews).toEqual([]);

    // Simulate a pre-upgrade space.updated event with legacy savedViews shape in event_log
    const oldView = {
      id: "legacy-1",
      name: "Old",
      filterText: "",
      statusFilter: "all",
      priorityFilter: "urgent",
      waitingFilter: "all",
      labelFilter: "all",
      sortKey: "priority",
      sortAsc: true,
    };
    const updated = core.updateSpace(spaceId, {
      settings: { savedViews: [{ ...view, id: "legacy-1", name: "Old", priorities: ["urgent"] }] },
    });
    const ev = core.listEvents({ limit: 5 }).find((e) => e.action === "space.updated");
    if (!ev) throw new Error("Expected space.updated event");
    core.conn.db
      .prepare("UPDATE spaces SET settings_json = ? WHERE id = ?")
      .run(JSON.stringify({ savedViews: [oldView] }), spaceId);
    core.conn.db
      .prepare("UPDATE event_log SET patch_after_json = ? WHERE id = ?")
      .run(JSON.stringify({ settings: { savedViews: [oldView] } }), ev.id);

    expect(() => core.undoEvent(ev.id)).not.toThrow();
    expect(core.getSpace(spaceId)?.version).toBeGreaterThan(updated.version);
  });

  it("reports saved views affected by deleting a label or status without stripping their filters", () => {
    const label = core.createLabel({ spaceId, name: "Weeding", color: "#10b981" });
    const statuses = core.listStatuses(spaceId);
    const inProgress = statuses.find((st) => st.group === "in_progress");
    const todo = statuses.find((st) => st.group === "todo");
    if (!inProgress || !todo) throw new Error("Missing expected statuses");

    core.updateSpace(spaceId, {
      settings: {
        savedViews: [
          { ...view, id: "v-label", name: "Weeds", labelIds: [label.id], statusIds: [] },
          { ...view, id: "v-status", name: "Active", labelIds: [], statusIds: [inProgress.id] },
        ],
      },
    });

    const deletedLabel = core.deleteLabel(label.id);
    expect(deletedLabel.affectedSavedViewCount).toBe(1);
    expect(deletedLabel.affectedSavedViewNames).toEqual(["Weeds"]);
    // Filter reference stays intact so the view doesn't silently turn into "everything"
    expect(core.getSpace(spaceId)?.settings.savedViews).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "v-label", labelIds: [label.id] })]),
    );

    const deletedStatus = core.deleteStatus(inProgress.id, todo.id);
    expect(deletedStatus.affectedSavedViewCount).toBe(1);
    expect(deletedStatus.affectedSavedViewNames).toEqual(["Active"]);
    expect(core.getSpace(spaceId)?.settings.savedViews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "v-status", statusIds: [inProgress.id] }),
      ]),
    );
  });
});
