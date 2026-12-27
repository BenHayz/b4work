import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const TODAY = "2026-12-22";

describe("Today", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const plan = () => core.getTodaySummary(TODAY).scheduledItems.map(({ title }) => title);

  describe("Moving items within the day", () => {
    function addPlan() {
      return ["Water the plants", "Order seeds", "Sweep the shed"].map((title, idx) =>
        core.createItem({ title, scheduledFor: TODAY, position: `a${idx}` }),
      );
    }

    it("changes the time of day and the place in one go, and undo brings back the time", () => {
      const [water, seeds, sweep] = addPlan();
      if (!water || !seeds || !sweep) throw new Error("No items");

      core.reorderTodayItems(
        {
          dateKey: TODAY,
          moves: [
            { id: sweep.id, position: "a0", daySlot: "morning" },
            { id: water.id, position: "a1" },
            { id: seeds.id, position: "a2" },
          ],
        },
        { batchId: "to-the-morning" },
      );
      expect(plan()).toEqual(["Sweep the shed", "Water the plants", "Order seeds"]);
      expect(core.getItem(sweep.id)?.daySlot).toBe("morning");

      core.undoBatch("to-the-morning");
      expect(core.getItem(sweep.id)?.daySlot).toBeNull();
    });

    it("doesn't change items that stay in their time", () => {
      const [water, seeds] = addPlan();
      if (!water || !seeds) throw new Error("No items");
      const [first] = core.reorderTodayItems({
        dateKey: TODAY,
        moves: [
          { id: seeds.id, position: "a0", daySlot: null },
          { id: water.id, position: "a1" },
        ],
      });
      expect(first?.version).toBe(seeds.version);
      expect(core.getItem(water.id)?.version).toBe(water.version);
    });

    it("puts what is added later at the end", () => {
      const [water, seeds, sweep] = addPlan();
      if (!water || !seeds || !sweep) throw new Error("No items");
      const order = [sweep, water, seeds].map(({ id }, idx) => ({ id, position: `m${idx}` }));
      core.reorderTodayItems({ dateKey: TODAY, moves: order });
      core.createItem({ title: "Fix the gate", scheduledFor: TODAY, position: "a0" });
      expect(plan()).toEqual(["Sweep the shed", "Water the plants", "Order seeds", "Fix the gate"]);
    });

    it("leaves everything as it was when one of the items isn't planned for that day", () => {
      const [water] = addPlan();
      const other = core.createItem({ title: "File taxes" });
      if (!water) throw new Error("No items");
      expect(() =>
        core.reorderTodayItems({
          dateKey: TODAY,
          moves: [
            { id: water.id, position: "a9", daySlot: "evening" },
            { id: other.id, position: "b0" },
          ],
        }),
      ).toThrow("not scheduled");
      expect(core.getItem(water.id)?.daySlot).toBeNull();
      expect(plan()[0]).toBe("Water the plants");
    });
  });

  describe("What is left from earlier days", () => {
    it("leaves out what needs the user, because that is listed already", () => {
      core.createItem({ title: "Sharpen the shears", scheduledFor: "2026-12-18" });
      core.createItem({
        title: "Pick a color",
        scheduledFor: "2026-12-18",
        waitingOn: "me",
      });
      const summary = core.getTodaySummary(TODAY);
      expect(summary.rolloverItems.map(({ title }) => title)).toEqual(["Sharpen the shears"]);
      expect(summary.needsMeItems.map(({ title }) => title)).toEqual(["Pick a color"]);
    });

    it("brings back more than a week of it in one go", () => {
      for (let i = 0; i < 60; i += 1) {
        core.createItem({ title: `Chore ${i}`, scheduledFor: "2026-12-15" });
      }
      const { batchId, count } = core.welcomeBackClear({ action: "keep_today", dateKey: TODAY });
      expect(count).toBe(60);
      expect(plan()).toHaveLength(60);

      core.undoBatch(batchId);
      expect(plan()).toEqual([]);
      expect(core.getTodaySummary(TODAY).rolloverItems).toHaveLength(60);
    });
  });

  describe("What needs the user", () => {
    it("puts the most urgent items first, and the newest within each priority", () => {
      let time = Date.parse("2026-12-22T09:00:00.000Z");
      const dated = new B4WorkCore(":memory:", { clock: () => new Date(time) });
      const add = (title: string, priority?: "none" | "low" | "medium" | "high" | "urgent") => {
        time += 60_000;
        return dated.createItem({ title, waitingOn: "me", priority });
      };
      add("No priority");
      add("Low task", "low");
      add("Older high", "high");
      add("Medium task", "medium");
      add("Urgent task", "urgent");
      add("Newer high", "high");

      expect(dated.getTodaySummary(TODAY).needsMeItems.map(({ title }) => title)).toEqual([
        "Urgent task",
        "Newer high",
        "Older high",
        "Medium task",
        "Low task",
        "No priority",
      ]);
      dated.close();
    });
  });

  describe("large lists past every display limit (#178)", () => {
    it("reports true totals, keeps urgent/upcoming due items visible, moves all rollover items in one undoable batch, and counts Space pages", () => {
      const { space } = core.createSpace({ name: "Operations", template: "project" });

      // 63 Needs me (> 50 limit)
      for (let i = 0; i < 63; i += 1) {
        core.createItem({ spaceId: space.id, title: `Waiting ${i}`, waitingOn: "me" });
      }
      // 46 Due: 45 overdue + 1 urgent due tomorrow (> 30 limit)
      for (let i = 0; i < 45; i += 1) {
        core.createItem({
          spaceId: space.id,
          title: `Old overdue ${i}`,
          dueAt: "2026-11-01T23:59:59.000Z",
        });
      }
      core.createItem({
        spaceId: space.id,
        title: "Urgent bill for tomorrow",
        priority: "urgent",
        dueAt: "2026-12-23T23:59:59.000Z",
      });
      // 230 Left from earlier (> 200 limit)
      for (let i = 0; i < 230; i += 1) {
        core.createItem({
          spaceId: space.id,
          title: `Leftover ${i}`,
          scheduledFor: "2026-12-10",
        });
      }
      // 120 Planned for today (after moving all 230 -> 350 > 200 limit)
      for (let i = 0; i < 120; i += 1) {
        core.createItem({
          spaceId: space.id,
          title: `Planned ${i}`,
          scheduledFor: TODAY,
        });
      }
      // 60 With agents (> 50 limit)
      for (let i = 0; i < 60; i += 1) {
        core.createItem({
          spaceId: space.id,
          title: `Agent task ${i}`,
          waitingOn: "agent",
        });
      }
      // 27 Space pages (> 6 limit)
      for (let i = 0; i < 27; i += 1) {
        core.createPage({ spaceId: space.id, title: `Page ${i}`, contentMd: `Body ${i}` });
      }

      const summary = core.getTodaySummary(TODAY);
      expect(summary.needsMeItems).toHaveLength(50);
      expect(summary.needsMeTotal).toBe(63);
      expect(summary.dueItems).toHaveLength(30);
      expect(summary.dueTotal).toBe(46);
      expect(summary.overdueCount).toBe(45);
      // Urgent bill due tomorrow is NEVER hidden behind the 45 overdue items!
      expect(summary.dueItems?.[0]?.title).toBe("Urgent bill for tomorrow");
      expect(summary.rolloverItems).toHaveLength(200);
      expect(summary.rolloverTotal).toBe(230);
      expect(summary.scheduledItems).toHaveLength(120);
      expect(summary.scheduledTotal).toBe(120);
      expect(summary.scheduledOpenTotal).toBe(120);
      expect(summary.waitingOnAgentItems).toHaveLength(50);
      expect(summary.waitingOnAgentTotal).toBe(60);

      // Move ALL 230 rollover items to today in one undoable batch (not capped at 200!)
      const cleared = core.welcomeBackClear({ action: "keep_today", dateKey: TODAY });
      expect(cleared.count).toBe(230);
      const afterMove = core.getTodaySummary(TODAY);
      expect(afterMove.rolloverTotal).toBe(0);
      expect(afterMove.scheduledItems).toHaveLength(200);
      expect(afterMove.scheduledTotal).toBe(350);
      expect(afterMove.scheduledOpenTotal).toBe(350);

      // Single Undo puts all 230 back cleanly
      core.undoBatch(cleared.batchId);
      expect(core.getTodaySummary(TODAY).rolloverTotal).toBe(230);

      // Weekly review & Space overview also report true totals
      const review = core.getWeeklyReview({ date: TODAY });
      expect(review.needsMe).toHaveLength(50);
      expect(review.needsMeTotal).toBe(63);
      expect(review.dueSoonTotal).toBe(46);

      const overview = core.getSpaceOverview(space.id, { dateKey: TODAY });
      expect(overview?.needsMe).toHaveLength(50);
      expect(overview?.needsMeTotal).toBe(63);
      expect(overview?.pages).toHaveLength(6);
      expect(overview?.pagesTotal).toBe(27);
    });
  });
});
