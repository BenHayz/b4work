import { shiftDateKey, shiftDateKeyMonths } from "@b4work/contracts/date";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";

describe("Recent completed window and archiving old finished items (#145)", () => {
  const NOW = new Date(2026, 11, 26, 12, 0, 0); // Sat, Dec 26, 2026
  const TODAY = "2026-12-26";
  const TWO_WEEKS_AGO = shiftDateKey(TODAY, -14); // 2026-12-12

  let core: B4WorkCore;
  let commands: CommandRegistry;
  let spaceId: string;
  let todoId: string;
  let doneId: string;
  let canceledId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", { clock: () => NOW });
    commands = new CommandRegistry(core);
    const { space, statuses } = core.createSpace({ name: "Catering", template: "project" });
    spaceId = space.id;
    todoId = statuses.find((s) => s.group === "todo")?.id as string;
    doneId = statuses.find((s) => s.group === "done")?.id as string;
    canceledId = statuses.find((s) => s.group === "canceled")?.id as string;
  });

  afterEach(() => core.close());

  function localNoonIso(dateKey: string): string {
    const [y = 2026, m = 1, d = 1] = dateKey.split("-").map(Number);
    return new Date(y, m - 1, d, 12, 0, 0).toISOString();
  }

  function seedYearSpace() {
    // 25 open items
    const openIds: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      openIds.push(core.createItem({ spaceId, title: `Open order ${i}`, statusId: todoId }).id);
    }

    // 500 finished items spread across the year:
    // - 10 finished within the last week (Dec 20..25)
    // - 10 finished 8..14 days ago (Dec 12..18)  -> total 20 within last 14 days
    // - 30 finished 15..29 days ago (Nov 27..Dec 11)
    // - 150 finished 1..3 months ago (Sep 27..Nov 25)
    // - 300 finished > 3 months ago (Jan 10..Sep 25)
    const buckets: Array<{ count: number; startDate: string; stepDays?: number }> = [
      { count: 10, startDate: "2026-12-20" }, // last 7 days (on/after Dec 19)
      { count: 10, startDate: "2026-12-12" }, // 8..14 days ago (on/after Dec 12, before Dec 19)
      { count: 30, startDate: "2026-11-27" }, // > 14 days ago, within 1 month (on/after Nov 26)
      { count: 150, startDate: "2026-09-27" }, // > 1 month ago, within 3 months (on/after Sep 26)
      { count: 300, startDate: "2026-01-10" }, // > 3 months ago (before Sep 26)
    ];

    const doneIds: string[] = [];
    let seq = 0;
    for (const bucket of buckets) {
      for (let i = 0; i < bucket.count; i += 1) {
        seq += 1;
        const day = shiftDateKey(bucket.startDate, i % 5);
        const item = core.createItem({ spaceId, title: `Finished event ${seq}`, statusId: todoId });
        core.updateItem(item.id, { completedAt: localNoonIso(day) });
        doneIds.push(item.id);
      }
    }

    return { openIds, doneIds };
  }

  it("filters by recentCompletedFrom, counts open/done/hidden accurately, and leaves search/status queries complete", () => {
    seedYearSpace();

    // Default two-week window: returns 25 open + 20 recent done = 45 items (no pagination!)
    const windowFilter = {
      spaceId,
      topLevelOnly: true,
      openFirst: true,
      recentCompletedFrom: TWO_WEEKS_AGO,
    };
    const items = core.listItems(windowFilter);
    expect(items).toHaveLength(45);

    const totals = core.countItemTotals(windowFilter);
    expect(totals).toEqual({ total: 45, openCount: 25, doneCount: 20, canceledCount: 0 });

    const grouped = core.countItemGroups(windowFilter, { dateKey: TODAY });
    expect(grouped.total).toBe(45);
    expect(grouped.openCount).toBe(25);
    expect(grouped.doneCount).toBe(20);
    expect(grouped.canceledCount).toBe(0);
    expect(grouped.groupCounts.status[todoId]).toBe(25);
    expect(grouped.groupCounts.status[doneId]).toBe(20);

    const hidden = core.countHiddenCompleted(windowFilter);
    expect(hidden.count).toBe(480);
    expect(hidden.byStatus).toEqual({ [doneId]: 480 });

    // Asking for Done directly (without recentCompletedFrom) returns all 500 done items
    const allDoneTotals = core.countItemTotals({ spaceId, topLevelOnly: true, statusId: [doneId] });
    expect(allDoneTotals).toEqual({ total: 500, openCount: 0, doneCount: 500, canceledCount: 0 });
  });

  it("previews all four age cutoffs, reports Markdown folder configuration, and archives >200 items in one undoable batch", () => {
    seedYearSpace();

    // Markdown folder off by default
    const previewOff = core.previewArchiveDoneItems({
      spaceId,
      statusId: doneId,
      dateKey: TODAY,
    });
    expect(previewOff).toEqual({
      spaceId,
      statusId: doneId,
      statusName: "Done",
      dateKey: TODAY,
      counts: {
        week: 490, // 10 + 30 + 150 + 300
        month: 450, // 150 + 300
        three_months: 300,
        all: 500,
      },
      cutoffs: {
        week: shiftDateKey(TODAY, -7),
        month: shiftDateKeyMonths(TODAY, -1),
        three_months: shiftDateKeyMonths(TODAY, -3),
      },
      hasMarkdownFolder: false,
    });

    // Configure Markdown folder -> preview notices it
    core.setVaultMirrorDir("/Users/alex/Documents/B4Work-Vault");
    expect(
      core.previewArchiveDoneItems({ spaceId, statusId: doneId, dateKey: TODAY }).hasMarkdownFolder,
    ).toBe(true);

    // Archive older than a month (450 items > 200 cap!) in ONE undoable step
    const archived = core.archiveDoneItems({
      spaceId,
      statusId: doneId,
      olderThan: "month",
      dateKey: TODAY,
    });
    expect(archived.archivedCount).toBe(450);
    expect(archived.batchId).toBeTruthy();

    // 25 open + 50 remaining done stay active; 450 are archived
    expect(core.countItemTotals({ spaceId, topLevelOnly: true })).toEqual({
      total: 75,
      openCount: 25,
      doneCount: 50,
      canceledCount: 0,
    });
    expect(core.countItems({ spaceId, archivedOnly: true })).toBe(450);

    // One global Undo restores ALL 450 items in a single step with a clear summary
    const undone = core.undoLatestUserAction();
    expect(undone?.status).toBe("undone");
    expect(undone?.status === "undone" && undone.summary).toBe("Archived 450 items");
    expect(undone?.status === "undone" && undone.undoneCount).toBe(450);
    expect(core.countItems({ spaceId, archivedOnly: true })).toBe(0);
    expect(core.countItemTotals({ spaceId, topLevelOnly: true })).toEqual({
      total: 525,
      openCount: 25,
      doneCount: 500,
      canceledCount: 0,
    });

    // One Redo re-archives ALL 450 items in a single step
    const undoBatchId = undone?.status === "undone" ? undone.undoBatchId : null;
    expect(undoBatchId).toBeTruthy();
    const redone = core.redoUndoBatch(undoBatchId as string);
    expect(redone).toHaveLength(450);
    expect(core.countItems({ spaceId, archivedOnly: true })).toBe(450);

    // Archiving "all" archives the remaining 50 done items too
    const rest = core.archiveDoneItems({
      spaceId,
      statusId: doneId,
      olderThan: "all",
      dateKey: TODAY,
    });
    expect(rest.archivedCount).toBe(50);
    expect(core.countItemTotals({ spaceId, topLevelOnly: true })).toEqual({
      total: 25,
      openCount: 25,
      doneCount: 0,
      canceledCount: 0,
    });
  });

  it("preserves cycle counts, subtask counts, Metrics, Weekly review, and leaves open parents' completed subtasks untouched", () => {
    const { openIds } = seedYearSpace();

    // Add a cycle containing 1 open item and 3 old completed items
    const cycle = core.createCycle({
      spaceId,
      name: "Winter Events",
      startDate: "2026-11-01",
      endDate: "2026-12-31",
    });
    core.updateItem(openIds[0] as string, { cycleId: cycle.id });
    for (let i = 1; i <= 3; i += 1) {
      const doneInCycle = core.createItem({
        spaceId,
        title: `Cycle done ${i}`,
        cycleId: cycle.id,
      });
      core.updateItem(doneInCycle.id, { completedAt: localNoonIso("2026-12-23") });
    }

    // Add a completed subtask under an OPEN parent -> must NOT be archived by archiveDoneItems
    const openParentId = openIds[1] as string;
    const completedSub = core.createItem({
      spaceId,
      parentId: openParentId,
      title: "Booked florist",
    });
    core.updateItem(completedSub.id, { completedAt: localNoonIso("2026-02-12") });
    core.createItem({ spaceId, parentId: openParentId, title: "Confirm menu" });

    // Add open, completed, and canceled subtasks under a DONE parent -> all cascade on archive and restore on Undo
    const doneParent = core.createItem({ spaceId, title: "Spring gala" });
    core.updateItem(doneParent.id, { completedAt: localNoonIso("2026-02-12") });
    const leftoverSub = core.createItem({
      spaceId,
      parentId: doneParent.id,
      title: "Send thank-you note",
    });
    const doneSubUnderDone = core.createItem({
      spaceId,
      parentId: doneParent.id,
      title: "Print tickets",
    });
    core.updateItem(doneSubUnderDone.id, { completedAt: localNoonIso("2026-02-12") });
    const canceledSubUnderDone = core.createItem({
      spaceId,
      parentId: doneParent.id,
      title: "Rent photo booth",
      statusId: canceledId,
    });

    const cycleBefore = core.listCyclesWithProgress(spaceId).find((c) => c.cycle.id === cycle.id);
    const metricsBefore = core.getMetricsSummary({ days: 14, dateKey: TODAY });
    const weeklyBefore = core.getWeeklyReview({ date: TODAY, week: "this" });
    const subtasksBefore = core.getSubtaskCounts([openParentId]);

    // Archive ALL done items in the Space
    const res = core.archiveDoneItems({
      spaceId,
      statusId: doneId,
      olderThan: "all",
      dateKey: TODAY,
    });
    expect(res.archivedCount).toBe(504); // 500 + 3 cycle done + 1 doneParent
    expect(res.affectedSubtasks).toBe(3); // open + done + canceled subtasks cascaded
    expect(core.getItem(leftoverSub.id)?.archivedAt).not.toBeNull();
    expect(core.getItem(doneSubUnderDone.id)?.archivedAt).not.toBeNull();
    expect(core.getItem(doneSubUnderDone.id)?.meta.archivedWithParentId).toBe(doneParent.id);
    expect(core.getItem(canceledSubUnderDone.id)?.archivedAt).not.toBeNull();
    expect(core.getItem(canceledSubUnderDone.id)?.meta.archivedWithParentId).toBe(doneParent.id);

    // Open parent's completed subtask stayed active and counted!
    expect(core.getItem(completedSub.id)?.archivedAt).toBeNull();
    expect(core.listSubtasks(openParentId).map((s) => s.id)).toContain(completedSub.id);
    expect(core.getSubtaskCounts([openParentId])).toEqual(subtasksBefore);

    // Cycle counts stay identical
    const cycleAfter = core.listCyclesWithProgress(spaceId).find((c) => c.cycle.id === cycle.id);
    expect(cycleAfter?.completedItems).toBe(cycleBefore?.completedItems);
    expect(cycleAfter?.totalItems).toBe(cycleBefore?.totalItems);

    // Metrics and Weekly review stay identical
    const metricsAfter = core.getMetricsSummary({ days: 14, dateKey: TODAY });
    expect(metricsAfter.total.itemsDone).toBe(metricsBefore.total.itemsDone);
    const weeklyAfter = core.getWeeklyReview({ date: TODAY, week: "this" });
    expect(weeklyAfter.done.total.itemsDone).toBe(weeklyBefore.done.total.itemsDone);

    // Search still finds archived done items
    const hits = core.search("Spring gala", { limit: 10, includeArchived: true });
    expect(hits.some((h) => h.id === doneParent.id && h.archived)).toBe(true);

    // Undo restores both the done parents AND all cascaded subtasks (open, completed, canceled)
    core.undoBatch(res.batchId);
    expect(core.getItem(doneParent.id)?.archivedAt).toBeNull();
    expect(core.getItem(leftoverSub.id)?.archivedAt).toBeNull();
    expect(core.getItem(doneSubUnderDone.id)?.archivedAt).toBeNull();
    expect(core.getItem(canceledSubUnderDone.id)?.archivedAt).toBeNull();
  });

  it("handles multiple done statuses independently and blocks agents and non-done statuses", () => {
    const paid = core.createStatus({ spaceId, name: "Paid", group: "done", color: "#22c55e" });
    const deliveredItem = core.createItem({ spaceId, title: "Delivered cake" });
    core.updateItem(deliveredItem.id, {
      statusId: doneId,
      completedAt: localNoonIso("2026-02-12"),
    });
    const paidItem = core.createItem({ spaceId, title: "Paid invoice" });
    core.updateItem(paidItem.id, { statusId: paid.id, completedAt: localNoonIso("2026-02-12") });

    const hidden = core.countHiddenCompleted({
      spaceId,
      topLevelOnly: true,
      recentCompletedFrom: TWO_WEEKS_AGO,
    });
    expect(hidden.count).toBe(2);
    expect(hidden.byStatus).toEqual({ [doneId]: 1, [paid.id]: 1 });

    // Archiving only Paid leaves Done alone
    const res = core.archiveDoneItems({
      spaceId,
      statusId: paid.id,
      olderThan: "all",
      dateKey: TODAY,
    });
    expect(res.archivedCount).toBe(1);
    expect(core.getItem(paidItem.id)?.archivedAt).not.toBeNull();
    expect(core.getItem(deliveredItem.id)?.archivedAt).toBeNull();

    // Non-done statuses are rejected
    expect(() =>
      core.previewArchiveDoneItems({ spaceId, statusId: todoId, dateKey: TODAY }),
    ).toThrow(/finished status/i);
    expect(() =>
      core.archiveDoneItems({ spaceId, statusId: canceledId, olderThan: "all", dateKey: TODAY }),
    ).toThrow(/finished status/i);

    // Agents and proposals cannot invoke items.archive_done
    expect(commands.isProposable("items.archive_done")).toBe(false);
    expect(() =>
      core.archiveDoneItems(
        { spaceId, statusId: doneId, olderThan: "all", dateKey: TODAY },
        { actor: { type: "agent", id: "codex" } },
      ),
    ).toThrow(/human user/i);
  });
});
