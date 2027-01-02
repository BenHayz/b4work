import { dueDatesOf } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Audit #284: dates, scheduling, recurrence, Today, and habits", () => {
  let today: string;
  let core: B4WorkCore;

  beforeEach(() => {
    today = "2026-12-22";
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${today}T10:00:00`) });
  });

  afterEach(() => core.close());

  describe("[cefe4990] multi-day spans and canceled scheduled items", () => {
    it("uses effective end date in morning reminders, scheduledFor filters, and schedule group counts", () => {
      const { space } = core.createSpace({ name: "Travel", template: "project" });
      core.updateReminderSettings({ morningReminderEnabled: true, morningReminderTime: "09:00" });

      const trip = core.createItem({
        spaceId: space.id,
        title: "Winter conference",
        scheduledFor: "2026-12-20",
        meta: { connector: "ics", allDay: true, endDate: "2026-12-25" },
      });

      // Mid-span (Dec 22): NOT a rollover alert, INCLUDED in scheduledFor=2026-12-22, grouped in 'today'
      expect(core.checkMorningReminder(new Date("2026-12-22T10:00:00"))).toBeNull();
      expect(core.listItems({ scheduledFor: "2026-12-22" }).map((i) => i.id)).toContain(trip.id);
      expect(
        core.countItemGroups({ spaceId: space.id }, { dateKey: "2026-12-22" }).groupCounts.schedule,
      ).toEqual({ today: 1 });

      // After span ends (Dec 26): NOW triggers Left from earlier, excluded from Dec 26 scheduledFor, grouped in 'earlier'
      const alertAfter = core.checkMorningReminder(new Date("2026-12-26T10:00:00"));
      expect(alertAfter?.title).toBe("Left from earlier");
      expect(alertAfter?.text).toBe("Winter conference");
      expect(core.listItems({ scheduledFor: "2026-12-26" }).map((i) => i.id)).not.toContain(
        trip.id,
      );
      expect(
        core.countItemGroups({ spaceId: space.id }, { dateKey: "2026-12-26" }).groupCounts.schedule,
      ).toEqual({ earlier: 1 });
    });

    it("excludes canceled and done-group scheduled items from evening recap carryingForward and Today open counts", () => {
      const { space, statuses } = core.createSpace({ name: "Work", template: "project" });
      const canceledStatus = statuses.find((s) => s.group === "canceled");
      if (!canceledStatus) throw new Error("Expected canceled status");

      const openTask = core.createItem({
        spaceId: space.id,
        title: "Write specs",
        scheduledFor: today,
      });
      const canceledTask = core.createItem({
        spaceId: space.id,
        title: "Dropped workshop",
        scheduledFor: today,
        statusId: canceledStatus.id,
      });

      const draft = core.getEveningDraft(today);
      expect(draft.carryingForward.map((i) => i.id)).toEqual([openTask.id]);
      expect(draft.draftMd).toContain("Write specs");
      expect(draft.draftMd).not.toContain("Dropped workshop");

      const summary = core.getTodaySummary(today);
      expect(summary.scheduledTotal).toBe(2);
      expect(summary.scheduledOpenTotal).toBe(1);

      const scopedSummary = core.getTodaySummary(today, {
        agentSpaceScope: { allowsGlobal: false, allowedSpaceIds: [space.id] },
      });
      expect(scopedSummary.scheduledItems.map((i) => i.id)).toContain(canceledTask.id);
      expect(scopedSummary.scheduledOpenTotal).toBe(1);
    });
  });

  describe("[9b1df069] canonical 7-inclusive-day due window", () => {
    it("matches dueDatesOf('next_7d') (today..today+6) in Weekly review", () => {
      const { space } = core.createSpace({ name: "Ops", template: "project" });
      const day7 = dueDatesOf("next_7d", today).dueBefore; // 2026-12-28 (today + 6)
      expect(day7).toBe("2026-12-28");

      const inWindow = core.createItem({
        spaceId: space.id,
        title: "Day seven",
        dueAt: "2026-12-28T23:59:59.000Z",
      });
      const outOfWindow = core.createItem({
        spaceId: space.id,
        title: "Day eight",
        dueAt: "2026-12-29T23:59:59.000Z",
      });

      const review = core.getWeeklyReview({ date: today });
      expect(review.dueSoon.map((i) => i.id)).toContain(inWindow.id);
      expect(review.dueSoon.map((i) => i.id)).not.toContain(outOfWindow.id);

      const overview = core.getSpaceOverview(space.id, { dateKey: today });
      expect(overview?.open.dueNext7Days).toBe(1);
    });
  });

  describe("[5bc38b57] unscheduled waitingOn='me' items in Today dueItems", () => {
    it("keeps waitingOn='me' due items on future days and past the 50-item Needs me cap without duplicating visible Needs me items on today", () => {
      const { space } = core.createSpace({ name: "Client", template: "project" });

      const dueTomorrow = core.createItem({
        spaceId: space.id,
        title: "Approve tomorrow contract",
        waitingOn: "me",
        dueAt: "2026-12-23T23:59:59.000Z",
        estimatedMinutes: 90,
      });

      // On today (Dec 22), it is shown in Needs me so it is NOT duplicated in Due soon
      const todaySummary = core.getTodaySummary("2026-12-22");
      expect(todaySummary.needsMeItems.map((i) => i.id)).toContain(dueTomorrow.id);
      expect(todaySummary.dueItems?.map((i) => i.id)).not.toContain(dueTomorrow.id);

      // On tomorrow (Dec 23), Needs me is hidden on TodayView, so dueItems MUST include it for capacity/PlanPicker
      const tomorrowSummary = core.getTodaySummary("2026-12-23");
      expect(tomorrowSummary.dueItems?.map((i) => i.id)).toContain(dueTomorrow.id);

      // Beyond LIMIT 50 on today: add 55 higher-priority Needs me items so a low-priority item due today falls past 50
      const overflowDueToday = core.createItem({
        spaceId: space.id,
        title: "Overflow due today",
        waitingOn: "me",
        priority: "low",
        dueAt: "2026-12-22T23:59:59.000Z",
        estimatedMinutes: 60,
      });
      for (let i = 0; i < 55; i += 1) {
        core.createItem({
          spaceId: space.id,
          title: `Urgent waiting ${i}`,
          waitingOn: "me",
          priority: "urgent",
        });
      }

      const cappedToday = core.getTodaySummary("2026-12-22");
      expect(cappedToday.needsMeItems).toHaveLength(50);
      expect(cappedToday.needsMeItems.map((i) => i.id)).not.toContain(overflowDueToday.id);
      expect(cappedToday.dueItems?.map((i) => i.id)).toContain(overflowDueToday.id);
    });
  });

  describe("[4dbd4c67] skipRecurringOccurrence cycle carry and Today ordering", () => {
    it("clears expired Cycles on parent and subtasks while preserving in-range Cycles, and carries Today order atomically", () => {
      const { space } = core.createSpace({ name: "Engineering", template: "project" });
      core.setModuleConfig("cycles", { spaceId: space.id, enabled: true });

      const cycle = core.createCycle({
        spaceId: space.id,
        name: "Sprint 1",
        startDate: "2026-12-21",
        endDate: "2026-12-25",
      });

      const weeklyTask = core.createItem({
        spaceId: space.id,
        title: "Weekly deploy",
        scheduledFor: "2026-12-22",
        cycleId: cycle.id,
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const datedSub = core.createItem({
        spaceId: space.id,
        parentId: weeklyTask.id,
        title: "Cut tag",
        scheduledFor: "2026-12-22",
        cycleId: cycle.id,
      });
      const undatedSub = core.createItem({
        spaceId: space.id,
        parentId: weeklyTask.id,
        title: "Check alerts",
        cycleId: cycle.id,
      });

      // Daily task whose next occurrence (Dec 23) stays inside Sprint 1
      const dailyFirst = core.createItem({
        spaceId: space.id,
        title: "Morning check",
        scheduledFor: "2026-12-22",
        cycleId: cycle.id,
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      const dailySecond = core.createItem({
        spaceId: space.id,
        title: "Standup notes",
        scheduledFor: "2026-12-22",
        cycleId: cycle.id,
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });

      // Set explicit Today order on Dec 22: dailyFirst -> dailySecond -> weeklyTask
      core.reorderTodayItems({
        dateKey: "2026-12-22",
        moves: [
          { id: dailyFirst.id, position: "a0" },
          { id: dailySecond.id, position: "a1" },
          { id: weeklyTask.id, position: "a2" },
        ],
      });

      // Skip weeklyTask past Sprint 1 end (to 2026-12-29): cycleId cleared on parent AND subtasks!
      const skippedWeekly = core.skipRecurringOccurrence(
        weeklyTask.id,
        {},
        { batchId: "skip-weekly" },
      );
      expect(skippedWeekly.scheduledFor).toBe("2026-12-29");
      expect(skippedWeekly.cycleId).toBeNull();
      expect(core.getItem(datedSub.id)?.scheduledFor).toBe("2026-12-29");
      expect(core.getItem(datedSub.id)?.cycleId).toBeNull();
      expect(core.getItem(undatedSub.id)?.cycleId).toBeNull();

      // Skip dailySecond FIRST, then dailyFirst (reverse order!) -> Dec 23 preserves [dailyFirst, dailySecond] AND keeps Sprint 1!
      const skippedSecond = core.skipRecurringOccurrence(
        dailySecond.id,
        {},
        { batchId: "skip-second" },
      );
      const skippedFirst = core.skipRecurringOccurrence(
        dailyFirst.id,
        {},
        { batchId: "skip-first" },
      );
      expect(skippedSecond.cycleId).toBe(cycle.id);
      expect(skippedFirst.cycleId).toBe(cycle.id);

      const dec23Order = core.getTodaySummary("2026-12-23").scheduledItems.map((i) => i.id);
      expect(dec23Order).toEqual([dailyFirst.id, dailySecond.id]);

      // Undoing skip-weekly restores cycleId on parent & subtasks AND removes carried Dec 29 Today order atomically!
      core.undoBatch("skip-weekly");
      expect(core.getItem(weeklyTask.id)?.scheduledFor).toBe("2026-12-22");
      expect(core.getItem(weeklyTask.id)?.cycleId).toBe(cycle.id);
      expect(core.getItem(datedSub.id)?.cycleId).toBe(cycle.id);
      expect(core.getItem(undatedSub.id)?.cycleId).toBe(cycle.id);
    });
  });

  describe("[79a68a56] reorderHabits Space-scoped fallback avoids cross-Space key collisions", () => {
    it("allocates fresh keys strictly after non-target habits instead of clobbering aV/aW", () => {
      core.setModuleConfig("habits", { globalMode: "enabled" });
      const spaceA = core.createSpace({ name: "Health" }).space;
      const spaceB = core.createSpace({ name: "Study" }).space;
      core.setModuleConfig("habits", { spaceId: spaceA.id, enabled: true });
      core.setModuleConfig("habits", { spaceId: spaceB.id, enabled: true });

      const a1 = core.createHabit({ spaceId: spaceA.id, title: "Run", position: "aV" });
      const a2 = core.createHabit({ spaceId: spaceA.id, title: "Stretch", position: "aW" });
      const b1 = core.createHabit({ spaceId: spaceB.id, title: "Read", position: "aX" });
      const b2 = core.createHabit({ spaceId: spaceB.id, title: "Write", position: "aY" });

      // Simulate colliding positions in Space B (triggering the fallback path)
      core.conn.db
        .prepare("UPDATE habits SET position = 'aV' WHERE id IN (?, ?)")
        .run(b1.id, b2.id);

      const reordered = core.reorderHabits(
        { spaceId: spaceB.id, ids: [b2.id, b1.id] },
        { batchId: "reorder-b" },
      );
      const b2Pos = reordered.find((h) => h.id === b2.id)?.position;
      const b1Pos = reordered.find((h) => h.id === b1.id)?.position;

      if (!b2Pos || !b1Pos) throw new Error("Expected reordered positions");
      expect(b2Pos < b1Pos).toBe(true);
      // Must NOT collide with Space A's aV / aW!
      expect(b2Pos > a2.position).toBe(true);
      expect(new Set([a1.position, a2.position, b2Pos, b1Pos]).size).toBe(4);

      // Global habit list stays deterministically ordered with Space A intact
      expect(core.listHabits().map((h) => h.habit.id)).toEqual([a1.id, a2.id, b2.id, b1.id]);

      // Undo & Redo cleanly revert and reapply
      core.undoBatch("reorder-b");
      expect(core.getHabit(b1.id)?.position).toBe("aV");
      expect(core.getHabit(b2.id)?.position).toBe("aV");
      core.redoBatch("reorder-b");
      expect(core.getHabit(b2.id)?.position).toBe(b2Pos);
      expect(core.getHabit(b1.id)?.position).toBe(b1Pos);

      // Also verify empty-key fallback in Space B never re-allocates aV/aW
      core.conn.db.prepare("UPDATE habits SET position = '' WHERE id IN (?, ?)").run(b1.id, b2.id);
      const reorderedEmpty = core.reorderHabits({ spaceId: spaceB.id, ids: [b1.id, b2.id] });
      const b1EmptyPos = reorderedEmpty.find((h) => h.id === b1.id)?.position;
      const b2EmptyPos = reorderedEmpty.find((h) => h.id === b2.id)?.position;
      if (!b1EmptyPos || !b2EmptyPos) throw new Error("Expected fallback positions");
      expect(b1EmptyPos > a2.position).toBe(true);
      expect(b1EmptyPos < b2EmptyPos).toBe(true);
    });
  });
});
