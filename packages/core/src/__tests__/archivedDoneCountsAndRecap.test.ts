import type { Actor, StatusGroup } from "@b4work/contracts";
import { describeCycle, isCycleBehind } from "@b4work/contracts/cycles";
import { formatDateRange } from "@b4work/contracts/date";
import { inPlainWords } from "@b4work/contracts/wikiLinks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const AGENT: Actor = { type: "agent", id: "claude-code" };

describe("Archived finished items stay counted in cycles, subtasks, and daily recaps (#71)", () => {
  const systemTimeZone = process.env.TZ;

  beforeEach(() => {
    process.env.TZ = "America/New_York";
  });

  afterEach(() => {
    if (systemTimeZone === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = systemTimeZone;
  });

  it("keeps cycle, subtask, overview, weekly review page, and recap counts unchanged when finished items are archived", () => {
    let now = new Date("2026-12-25T15:00:00"); // 2 days left in Dec 21–27
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space, statuses } = core.createSpace({ name: "Shop", template: "project" });
      const statusId = (group: StatusGroup) => statuses.find((s) => s.group === group)?.id;

      const week52 = core.createCycle({
        spaceId: space.id,
        name: "Week 52",
        startDate: "2026-12-21",
        endDate: "2026-12-27",
      });

      // 10 items in Week 52: 8 finished today, 2 still open
      const doneCycleItems = Array.from({ length: 8 }, (_, idx) => {
        const item = core.createItem({
          spaceId: space.id,
          title: idx === 0 ? "Paint the door" : `Cycle task ${idx + 1}`,
          cycleId: week52.id,
        });
        return core.updateItem(item.id, { statusId: statusId("done") });
      });
      const openCycleItems = [
        core.createItem({ spaceId: space.id, title: "Open task 9", cycleId: week52.id }),
        core.createItem({ spaceId: space.id, title: "Open task 10", cycleId: week52.id }),
      ] as const;
      // Canceled items in the cycle never count (neither active nor archived)
      core.createItem({
        spaceId: space.id,
        title: "Canceled task",
        cycleId: week52.id,
        statusId: statusId("canceled"),
      });

      // Parent with 5 subtasks: 3 finished today, 2 open
      const parent = core.createItem({ spaceId: space.id, title: "Stock the shelves" });
      const doneSubtasks = Array.from({ length: 3 }, (_, idx) => {
        const sub = core.createItem({
          spaceId: space.id,
          parentId: parent.id,
          title: `Done subtask ${idx + 1}`,
        });
        return core.updateItem(sub.id, { statusId: statusId("done") });
      });
      const openSubtasks = [
        core.createItem({ spaceId: space.id, parentId: parent.id, title: "Open subtask 4" }),
        core.createItem({ spaceId: space.id, parentId: parent.id, title: "Open subtask 5" }),
      ] as const;

      // Archived open blocker still stops blocking (sanity check)
      const blocker = core.createItem({ spaceId: space.id, title: "Waiting on paint" });
      const blocked = core.createItem({
        spaceId: space.id,
        title: "Install signs",
        blockedByIds: [blocker.id],
      });
      expect(core.getActiveBlockerCounts([blocked.id])[blocked.id]).toBe(1);
      core.updateItem(blocker.id, { archivedAt: now.toISOString() });
      expect(core.getActiveBlockerCounts([blocked.id])[blocked.id]).toBeUndefined();

      const assertAllCountsMatchBeforeArchiving = () => {
        // Cycles view (listCyclesWithProgress)
        const [progress] = core.listCyclesWithProgress(space.id);
        if (!progress) throw new Error("Expected cycle progress");
        expect(progress).toMatchObject({
          cycle: { id: week52.id, status: "active" },
          totalItems: 10,
          completedItems: 8,
          inProgressItems: 0,
          percentComplete: 80,
          canceledItems: 1,
        });
        expect(describeCycle({ ...progress.cycle, ...progress }, "2026-12-25")).toEqual([
          formatDateRange("2026-12-21", "2026-12-27"),
          "2 days left",
          "8 of 10 done",
          "1 canceled",
        ]);
        expect(isCycleBehind({ ...progress.cycle, ...progress }, "2026-12-25")).toBe(false);

        // Today / CLI / MCP active cycles (listCycles & bootstrap)
        expect(core.listCycles({ dateKey: "2026-12-25", spaceId: space.id })).toMatchObject([
          { id: week52.id, totalItems: 10, completedItems: 8, percentComplete: 80 },
        ]);
        expect(core.getBootstrap().activeCycles).toMatchObject([
          { id: week52.id, totalItems: 10, completedItems: 8, percentComplete: 80 },
        ]);

        // Space Overview (also powers MCP b4work_get_space_context and `b4work space`)
        expect(core.getSpaceOverview(space.id, { dateKey: "2026-12-25" })?.cycles).toMatchObject([
          { cycle: { id: week52.id }, totalItems: 10, completedItems: 8, percentComplete: 80 },
        ]);

        // Weekly Review & Weekly Review Page
        expect(core.getWeeklyReview({ date: "2026-12-25" }).cycles).toMatchObject([
          { id: week52.id, totalItems: 10, completedItems: 8, percentComplete: 80 },
        ]);
        const { page } = core.writeWeeklyPage({ date: "2026-12-25", week: "this" });
        expect(page.contentMd).toContain("- **Shop · Week 52:** 8 of 10 done");

        // Subtask counts
        expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ total: 5, completed: 3 });

        // Daily log recap agrees with Metrics on all 11 finished items (8 cycle + 3 subtasks)
        const recap = core.getEveningDraft("2026-12-25");
        const metrics = core.getMetricsSummary({ days: 1, dateKey: "2026-12-25" });
        expect(recap.completedItems.map((item) => item.id).sort()).toEqual(
          metrics.doneItems.map((item) => item.id).sort(),
        );
        expect(recap.completedItems).toHaveLength(11);
        expect(recap.draftMd).toContain("- Paint the door *(Shop)*");
      };

      // Check before archiving
      assertAllCountsMatchBeforeArchiving();

      // Archive all 8 finished cycle items and all 3 finished subtasks
      for (const item of [...doneCycleItems, ...doneSubtasks]) {
        core.updateItem(item.id, { archivedAt: now.toISOString() });
      }

      // Every single count stays identical after archiving finished items!
      assertAllCountsMatchBeforeArchiving();

      // Archiving an OPEN cycle item (without completing it) drops it from the cycle total (8 of 9)
      core.updateItem(openCycleItems[0].id, { archivedAt: now.toISOString() });
      expect(core.listCyclesWithProgress(space.id)[0]).toMatchObject({
        totalItems: 9,
        completedItems: 8,
        percentComplete: 89,
      });

      // Archiving an OPEN subtask (without completing it) drops it from the subtask total (3 of 4)
      core.updateItem(openSubtasks[0].id, { archivedAt: now.toISOString() });
      expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ total: 4, completed: 3 });

      // Soft-deleting an archived completed subtask excludes it from counts (2 of 3)
      const [firstDoneSubtask] = doneSubtasks;
      if (!firstDoneSubtask) throw new Error("Expected done subtask");
      core.deleteItem(firstDoneSubtask.id);
      expect(core.getSubtaskCounts([parent.id])[parent.id]).toEqual({ total: 3, completed: 2 });

      // Unarchive the open cycle item, complete both remaining open cycle items, and archive all 10
      core.updateItem(openCycleItems[0].id, { archivedAt: null });
      for (const item of openCycleItems) {
        core.updateItem(item.id, { statusId: statusId("done") });
        core.updateItem(item.id, { archivedAt: now.toISOString() });
      }

      expect(core.listCyclesWithProgress(space.id)[0]).toMatchObject({
        cycle: { id: week52.id, status: "active" },
        totalItems: 10,
        completedItems: 10,
        percentComplete: 100,
      });

      // After the cycle ends, archiving all 10 finished items still shows "10 of 10 done" (never "no items")
      now = new Date("2026-12-28T10:00:00");
      expect(core.listCyclesWithProgress(space.id)[0]).toMatchObject({
        cycle: { id: week52.id, status: "completed" },
        totalItems: 10,
        completedItems: 10,
        percentComplete: 100,
      });
      const { page: completedWeekPage } = core.writeWeeklyPage({
        date: "2026-12-28",
        week: "last",
      });
      expect(completedWeekPage.contentMd).toContain("- **Shop · Week 52:** 10 of 10 done");
      expect(completedWeekPage.contentMd).not.toContain("no items");
    } finally {
      core.close();
    }
  });

  it("excludes items planned for today that were finished on an earlier day, and excludes sample items", () => {
    let now = new Date("2026-12-23T11:00:00");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const early = core.createItem({
        title: "Finished two days early",
        scheduledFor: "2026-12-25",
      });
      core.updateItem(early.id, { completedAt: now.toISOString() });

      now = new Date("2026-12-25T16:00:00");
      core.addSample(); // Sample completed items must not leak into Done
      const doneToday = core.createItem({ title: "Finished today" });
      core.updateItem(doneToday.id, { completedAt: now.toISOString() });
      core.updateItem(doneToday.id, { archivedAt: now.toISOString() });

      const draftToday = core.getEveningDraft("2026-12-25");
      expect(draftToday.completedItems.map((i) => i.title)).toEqual(["Finished today"]);
      expect(draftToday.draftMd).toContain("- Finished today");
      expect(draftToday.draftMd).not.toContain("Finished two days early");

      const draftEarlier = core.getEveningDraft("2026-12-23");
      expect(draftEarlier.completedItems.map((i) => i.title)).toEqual(["Finished two days early"]);
      expect(draftEarlier.draftMd).toContain("- Finished two days early");
    } finally {
      core.close();
    }
  });

  it("escapes Markdown formatting and HTML tags in daily recap titles and entries", () => {
    const now = new Date("2026-12-25T18:00:00");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space } = core.createSpace({ name: "R&D *Core*", template: "project" });

      const math = core.createItem({ spaceId: space.id, title: "Compute 5*4*3" });
      core.updateItem(math.id, { completedAt: now.toISOString() });
      const html = core.createItem({ title: "Fix the <script> tag" });
      core.updateItem(html.id, { completedAt: now.toISOString() });
      const numbered = core.createItem({ title: "1. Buy milk" });
      core.updateItem(numbered.id, { completedAt: now.toISOString() });

      // Still open item with Markdown/HTML characters
      core.createItem({ title: "Review 2*3*4 and <img>", scheduledFor: "2026-12-25" });

      // Focus session, habit, and agent event with Markdown/HTML characters
      core.logManualFocusSession({
        dateKey: "2026-12-25",
        actualMinutes: 25,
        label: "Compute 5*4*3",
      });
      const habit = core.createHabit({ title: "Read 5*4 pages <3" });
      core.logHabit({ habitId: habit.id, dateKey: "2026-12-25", completed: true });
      core.createItem({ spaceId: space.id, title: "Inspect <script> tag" }, { actor: AGENT });

      const draft = core.getEveningDraft("2026-12-25");

      // Structured fields stay raw plain text
      expect(draft.completedItems.map((i) => i.title)).toContain("Compute 5*4*3");
      expect(draft.completedItems.map((i) => i.title)).toContain("Fix the <script> tag");

      // Markdown draft escapes asterisks, tags, and ordered-list prefixes safely
      expect(draft.draftMd).toContain("- Compute 5\\*4\\*3 *(R&D \\*Core\\*)*");
      expect(draft.draftMd).toContain("- Fix the \\<script> tag");
      expect(draft.draftMd).toContain("- 1\\. Buy milk");
      expect(draft.draftMd).toContain("- [ ] Review 2\\*3\\*4 and \\<img>");
      expect(draft.draftMd).toContain("Compute 5\\*4\\*3 (25m)");
      expect(draft.draftMd).toContain("- Read 5\\*4 pages <3");
      expect(draft.draftMd).toContain('Created task "Inspect \\<script> tag"');

      // Rendering the Markdown lines back to plain text preserves the exact titles!
      const lines = draft.draftMd.split("\n");
      const doneMathLine = lines.find((l) => l.includes("5\\*4\\*3") && l.startsWith("- "));
      const doneScriptLine = lines.find((l) => l.includes("\\<script>") && l.startsWith("- Fix"));
      const openLine = lines.find((l) => l.startsWith("- [ ] "));
      expect(inPlainWords(doneMathLine?.slice(2) ?? "")).toBe("Compute 5*4*3 (R&D *Core*)");
      expect(inPlainWords(doneScriptLine?.slice(2) ?? "")).toBe("Fix the <script> tag (Personal)");
      expect(inPlainWords(openLine?.slice(6) ?? "")).toBe("Review 2*3*4 and <img>");
    } finally {
      core.close();
    }
  });

  it("finds earlier days' completed items even when more than 200 newer items were finished afterward", () => {
    let now = new Date("2026-12-01T14:00:00");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const dec1Items = Array.from({ length: 6 }, (_, idx) => {
        const item = core.createItem({ title: `Dec 1 item ${idx + 1}` });
        core.updateItem(item.id, { completedAt: now.toISOString() });
        if (idx % 2 === 0) {
          core.updateItem(item.id, { archivedAt: now.toISOString() });
        }
        return item;
      });

      // Complete 230 newer items across later days (> old LIMIT 200)
      now = new Date("2026-12-20T12:00:00");
      for (let i = 0; i < 230; i += 1) {
        const item = core.createItem({ title: `Later item ${i}` });
        core.updateItem(item.id, { completedAt: now.toISOString() });
      }

      const dec1Draft = core.getEveningDraft("2026-12-01");
      expect(dec1Draft.completedItems.map((i) => i.id).sort()).toEqual(
        dec1Items.map((i) => i.id).sort(),
      );
      expect(dec1Draft.completedItems).toHaveLength(6);
      expect(dec1Draft.draftMd).toContain("### Done");
      expect(dec1Draft.draftMd).toContain("- Dec 1 item 1");
    } finally {
      core.close();
    }
  });

  it("finds yesterday's agent highlights even after more than 40 newer agent events happen today (with local timezone bounds)", () => {
    // Late evening in America/New_York (23:30 EST = next day 04:30 UTC)
    let now = new Date("2026-12-24T23:30:00");
    const core = new B4WorkCore(":memory:", { clock: () => now });
    try {
      const { space } = core.createSpace({ name: "Shop", template: "project" });

      core.createItem({ spaceId: space.id, title: "Yesterday late agent task" }, { actor: AGENT });

      // Early morning today (00:10 EST) + busy agent morning with 55 events (> old LIMIT 40)
      now = new Date("2026-12-25T00:10:00");
      core.createItem({ spaceId: space.id, title: "Today early agent task" }, { actor: AGENT });

      now = new Date("2026-12-25T09:00:00");
      for (let i = 0; i < 55; i += 1) {
        core.createItem({ spaceId: space.id, title: `Morning agent task ${i}` }, { actor: AGENT });
      }

      const yesterdayDraft = core.getEveningDraft("2026-12-24");
      expect(yesterdayDraft.agentHighlights).toHaveLength(1);
      expect(yesterdayDraft.agentHighlights[0]).toMatchObject({
        actorId: "claude-code",
        summary: 'Created task "Yesterday late agent task"',
      });
      expect(yesterdayDraft.draftMd).toContain("### What agents did");
      expect(yesterdayDraft.draftMd).toContain(
        '- **Claude Code:** Created task "Yesterday late agent task"',
      );
      expect(yesterdayDraft.draftMd).not.toContain("Today early agent task");

      const todayDraft = core.getEveningDraft("2026-12-25");
      expect(todayDraft.agentHighlights).toHaveLength(8);
      expect(todayDraft.agentHighlights.every((ev) => !ev.summary.includes("Yesterday"))).toBe(
        true,
      );
    } finally {
      core.close();
    }
  });
});
