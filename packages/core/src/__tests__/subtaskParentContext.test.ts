import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const TODAY = "2026-12-26";
const OVERDUE = "2026-12-24";
const DUE_SOON = "2026-12-28";
const due = (dateKey: string) => `${dateKey}T23:59:59.000Z`;

describe("Subtask parent context across core data shapes (#146)", () => {
  let core: B4WorkCore;
  let now: Date;
  let cateringId: string;
  let callsLabelId: string;

  beforeEach(() => {
    now = new Date(`${TODAY}T10:00:00`);
    core = new B4WorkCore(":memory:", { clock: () => now });
    const { space } = core.createSpace({ name: "Catering", template: "project" });
    cateringId = space.id;
    callsLabelId = core.createLabel({ spaceId: cateringId, name: "calls", color: "#3b82f6" }).id;
  });

  afterEach(() => core.close());

  function setupTwoEvents() {
    const museum = core.createItem({ spaceId: cateringId, title: "Museum event" });
    const tennis = core.createItem({ spaceId: cateringId, title: "Tennis club event" });

    const museumHelpers = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Book helpers",
      labelIds: [callsLabelId],
      scheduledFor: TODAY,
      dueAt: due(OVERDUE),
    });
    const tennisHelpers = core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Book helpers",
      labelIds: [callsLabelId],
      scheduledFor: TODAY,
      dueAt: due(OVERDUE),
    });

    const museumConfirm = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Confirm the date",
      waitingOn: "me",
      waitingNote: "Which hall?",
    });
    const tennisConfirm = core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Confirm the date",
      waitingOn: "me",
      waitingNote: "Indoor or outdoor?",
    });

    const museumOffer = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Send offer",
    });
    const tennisOffer = core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Send offer",
    });
    core.updateItem(museumOffer.id, { completedAt: now.toISOString() });
    core.updateItem(tennisOffer.id, { completedAt: now.toISOString() });

    return {
      museum,
      tennis,
      museumHelpers,
      tennisHelpers,
      museumConfirm,
      tennisConfirm,
      museumOffer,
      tennisOffer,
    };
  }

  it("populates parentTitle on create, get, update, rename, reparent, detach, and list queries", () => {
    const { museum, tennis, museumHelpers } = setupTwoEvents();

    expect(museum.parentTitle).toBeNull();
    expect(museumHelpers.parentTitle).toBe("Museum event");
    expect(core.getItem(museumHelpers.id)?.parentTitle).toBe("Museum event");

    // Mutating any other field preserves parentTitle in the returned Item
    const updated = core.updateItem(museumHelpers.id, { priority: "high" });
    expect(updated.parentTitle).toBe("Museum event");

    // Renaming the parent immediately updates parentTitle on reads
    core.updateItem(museum.id, { title: "Art museum event" });
    expect(core.getItem(museumHelpers.id)?.parentTitle).toBe("Art museum event");

    // Reparenting updates parentTitle in the mutation return value
    const reparented = core.updateItem(museumHelpers.id, { parentId: tennis.id });
    expect(reparented.parentTitle).toBe("Tennis club event");

    // Detaching clears parentTitle
    const detached = core.updateItem(museumHelpers.id, { parentId: null });
    expect(detached.parentId).toBeNull();
    expect(detached.parentTitle).toBeNull();

    // Label list query includes parentTitle on subtasks
    const byLabel = core.listItems({ spaceId: cateringId, labelId: callsLabelId });
    expect(byLabel.map((item) => [item.title, item.parentTitle])).toEqual([
      ["Book helpers", null],
      ["Book helpers", "Tennis club event"],
    ]);
  });

  it("populates parentTitle across Today, Deadlines, Weekly Review, Metrics, Search, History, and Pins", () => {
    const { museum, tennis, museumHelpers, tennisHelpers, museumConfirm } = setupTwoEvents();

    // Also add an unscheduled overdue subtask so it appears in Today's Due soon + Weekly review dueSoon
    const museumFlowers = core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Order flowers",
      dueAt: due(OVERDUE),
    });

    // Pin a subtask
    core.togglePin({ entityType: "item", id: museumHelpers.id });
    const pin = core.getBootstrap({ dateKey: TODAY }).pins.find((p) => p.id === museumHelpers.id);
    expect(pin).toMatchObject({
      entityType: "item",
      title: "Book helpers",
      parentTitle: "Museum event",
    });

    // Today summary
    const today = core.getTodaySummary(TODAY);
    expect(
      today.scheduledItems
        .filter((i) => i.title === "Book helpers")
        .map((i) => i.parentTitle)
        .sort(),
    ).toEqual(["Museum event", "Tennis club event"]);
    expect(
      today.needsMeItems
        .filter((i) => i.title === "Confirm the date")
        .map((i) => i.parentTitle)
        .sort(),
    ).toEqual(["Museum event", "Tennis club event"]);
    expect(today.dueItems?.find((i) => i.id === museumFlowers.id)?.parentTitle).toBe(
      "Museum event",
    );

    // Metrics & Weekly Review doneItems + Markdown weekly page
    const metrics = core.getMetricsSummary({ days: 7, dateKey: TODAY });
    expect(
      metrics.doneItems
        .filter((d) => d.title === "Send offer")
        .map((d) => d.parentTitle)
        .sort(),
    ).toEqual(["Museum event", "Tennis club event"]);

    const review = core.getWeeklyReview({ date: TODAY, week: "this" });
    expect(
      review.done.doneItems
        .filter((d) => d.title === "Send offer")
        .map((d) => d.parentTitle)
        .sort(),
    ).toEqual(["Museum event", "Tennis club event"]);
    expect(review.dueSoon.find((i) => i.id === museumFlowers.id)?.parentTitle).toBe("Museum event");

    const { page } = core.writeWeeklyPage({ date: TODAY, week: "this" });
    expect(page.contentMd).toContain("- Send offer · Museum event");
    expect(page.contentMd).toContain("- Send offer · Tennis club event");

    // Search results include parentId & parentTitle
    const found = core.search("helpers");
    expect(
      found.map((r) => ({ title: r.title, parentId: r.parentId, parentTitle: r.parentTitle })),
    ).toEqual(
      expect.arrayContaining([
        { title: "Book helpers", parentId: museum.id, parentTitle: "Museum event" },
        { title: "Book helpers", parentId: tennis.id, parentTitle: "Tennis club event" },
      ]),
    );

    // History entries include parentTitle for subtask updates & comments
    core.updateItem(museumHelpers.id, { priority: "high" });
    core.updateItem(tennisHelpers.id, { priority: "urgent" });
    core.createItemComment({
      itemId: museumConfirm.id,
      body: "Main hall confirmed.",
      kind: "note",
    });

    const history = core.listHistory({ limit: 10 });
    const helperUpdates = history.filter((e) => e.summary === 'Changed "Book helpers"');
    expect(helperUpdates.map((e) => e.parentTitle).sort()).toEqual([
      "Museum event",
      "Tennis club event",
    ]);
    const commentEntry = history.find((e) => e.entityType === "comment");
    expect(commentEntry?.parentTitle).toBe("Museum event");
  });

  it("counts subtasks in Space Overview attribute numbers while keeping status and open total top-level only", () => {
    const { museum, tennis } = setupTwoEvents();
    const blocker = core.createItem({ spaceId: cateringId, title: "Venue contract" });
    // Add one subtask for each remaining attribute bucket
    core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Print menus",
      dueAt: due(DUE_SOON),
    });
    core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Set up tables",
      blockedByIds: [blocker.id],
    });
    core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Draft schedule",
      waitingOn: "agent",
    });
    core.createItem({
      spaceId: cateringId,
      parentId: tennis.id,
      title: "Check guest count",
      waitingOn: "other",
      waitingNote: "Sam: final headcount",
    });
    core.createItem({
      spaceId: cateringId,
      parentId: museum.id,
      title: "Archive receipts",
      waitingOn: "date",
    });

    const overview = core.getSpaceOverview(cateringId, { dateKey: TODAY });
    expect(overview).not.toBeNull();
    // 3 top-level open items: Museum event, Tennis club event, Venue contract
    expect(overview?.open).toEqual({
      total: 3,
      overdue: 2, // both "Book helpers" subtasks
      dueNext7Days: 1, // Print menus subtask
      blocked: 1, // Set up tables subtask
      withAgents: 1, // Draft schedule subtask
      withOthers: 1, // Check guest count subtask
      later: 1, // Archive receipts subtask
    });
    // Per-status counts remain top-level items only
    expect(
      Object.fromEntries((overview?.statuses ?? []).map((s) => [s.group, s.items])),
    ).toMatchObject({ todo: 3, done: 0 });
    expect(
      overview?.last7Days.doneItems
        .filter((d) => d.title === "Send offer")
        .map((d) => d.parentTitle)
        .sort(),
    ).toEqual(["Museum event", "Tennis club event"]);
  });
});
