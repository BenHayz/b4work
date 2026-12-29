import { isValidOrderKey } from "@b4work/contracts";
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

    it("clears startTime when reordering a non-calendar timed item into Any time or another slot, while preserving calendar event times", () => {
      const timed = core.createItem({
        title: "Dentist",
        scheduledFor: `${TODAY}T14:30`,
        position: "a0",
      });
      const calEvent = core.createItem({
        title: "15:00 Standup",
        scheduledFor: TODAY,
        position: "a1",
        source: "sense",
        externalRef: "ics:standup-1@example.com",
        meta: { connector: "ics", startTime: "15:00" },
      });

      // Dragging non-calendar timed item to Any time (daySlot: null) clears startTime in one undoable batch
      core.reorderTodayItems(
        {
          dateKey: TODAY,
          moves: [
            { id: timed.id, position: "a0", daySlot: null },
            { id: calEvent.id, position: "a1" },
          ],
        },
        { batchId: "clear-clock-time" },
      );
      expect(core.getItem(timed.id)?.daySlot).toBeNull();
      expect(core.getItem(timed.id)?.meta.startTime).toBeUndefined();

      core.undoBatch("clear-clock-time");
      expect(core.getItem(timed.id)?.meta.startTime).toBe("14:30");

      // Dragging non-calendar timed item to Morning sets daySlot and clears startTime
      core.reorderTodayItems({
        dateKey: TODAY,
        moves: [
          { id: timed.id, position: "a0", daySlot: "morning" },
          { id: calEvent.id, position: "a1", daySlot: "morning" },
        ],
      });
      expect(core.getItem(timed.id)?.daySlot).toBe("morning");
      expect(core.getItem(timed.id)?.meta.startTime).toBeUndefined();
      // Calendar event preserves its calendar clock time even when moved to Morning
      expect(core.getItem(calEvent.id)?.daySlot).toBe("morning");
      expect(core.getItem(calEvent.id)?.meta.startTime).toBe("15:00");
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

  describe("Today order retention (#150)", () => {
    it("never evicts today or near-term days when 30+ future days or yearly items are ordered, while pruning old past days and dead future buckets", () => {
      let currentDay = "2026-12-22";
      const dated = new B4WorkCore(":memory:", {
        clock: () => new Date(`${currentDay}T10:00:00`),
      });
      try {
        // Seed old past days (> 30 days ago) and a recent past day (<= 30 days ago)
        const oldPastItem = dated.createItem({ title: "Old past", scheduledFor: "2026-11-01" });
        const recentPastItem = dated.createItem({
          title: "Recent past",
          scheduledFor: "2026-12-10",
        });
        currentDay = "2026-11-01";
        dated.reorderTodayItems({
          dateKey: "2026-11-01",
          moves: [{ id: oldPastItem.id, position: "a0" }],
        });
        currentDay = "2026-12-10";
        dated.reorderTodayItems({
          dateKey: "2026-12-10",
          moves: [{ id: recentPastItem.id, position: "a0" }],
        });

        // Today (2026-12-22): order 3 items including a yearly repeating item
        currentDay = "2026-12-22";
        const yearly = dated.createItem({
          title: "Renew passport",
          scheduledFor: "2026-12-22",
          repeatRule: { frequency: "monthly", interval: 12, from: "scheduled" },
        });
        const second = dated.createItem({ title: "Feed the cat", scheduledFor: "2026-12-22" });
        const first = dated.createItem({ title: "Stretch", scheduledFor: "2026-12-22" });
        dated.reorderTodayItems({
          dateKey: "2026-12-22",
          moves: [
            { id: first.id, position: "a0" },
            { id: yearly.id, position: "a1" },
            { id: second.id, position: "a2" },
          ],
        });

        // Plan and sort 35 future days ahead (exceeding the old 30-date cap!)
        const futureDates: string[] = [];
        for (let offset = 1; offset <= 35; offset += 1) {
          const day = new Date(Date.UTC(2026, 11, 22 + offset)).toISOString().slice(0, 10);
          futureDates.push(day);
          const f1 = dated.createItem({ title: `Future ${offset} B`, scheduledFor: day });
          const f2 = dated.createItem({ title: `Future ${offset} A`, scheduledFor: day });
          dated.reorderTodayItems({
            dateKey: day,
            moves: [
              { id: f2.id, position: "a0" },
              { id: f1.id, position: "a1" },
            ],
          });
        }

        // Complete the yearly item so its next occurrence lands a full year ahead (2027-12-22)
        dated.updateItem(yearly.id, { completedAt: dated.nowIso() });

        // Also archive all items on one future day and trigger a save to verify dead future buckets prune
        const deadDay = "2027-06-15";
        const deadItem = dated.createItem({ title: "Canceled future trip", scheduledFor: deadDay });
        dated.reorderTodayItems({
          dateKey: deadDay,
          moves: [{ id: deadItem.id, position: "a0" }],
        });
        dated.updateItem(deadItem.id, { archivedAt: dated.nowIso() });
        // Re-save today to trigger retention pruning
        dated.reorderTodayItems({
          dateKey: "2026-12-22",
          moves: [
            { id: first.id, position: "a0" },
            { id: second.id, position: "a2" },
          ],
        });

        const stored = JSON.parse(
          (
            dated.conn.db
              .prepare("SELECT value_json FROM app_state WHERE key = 'today_order'")
              .get() as { value_json: string }
          ).value_json,
        ) as Record<string, Record<string, string>>;

        // Today is NEVER evicted, and keeps its exact order!
        expect(stored["2026-12-22"]).toBeDefined();
        expect(
          dated
            .getTodaySummary("2026-12-22")
            .scheduledItems.filter((i) => !i.completedAt)
            .map((i) => i.title),
        ).toEqual(["Stretch", "Feed the cat"]);

        // Recent past day (<= 30 days ago) stays; old past day (> 30 days ago) was pruned
        expect(stored["2026-12-10"]).toBeDefined();
        expect(stored["2026-11-01"]).toBeUndefined();

        // All 35 active future days AND the yearly occurrence a year ahead (2027-12-22) stay!
        for (const day of futureDates) {
          expect(stored[day]).toBeDefined();
        }
        expect(stored["2027-12-22"]).toBeDefined();
        expect(dated.getTodaySummary("2027-12-22").scheduledItems.map((i) => i.title)).toEqual([
          "Renew passport",
        ]);

        // Dead future bucket (whose only item was archived) was pruned
        expect(stored[deadDay]).toBeUndefined();
      } finally {
        dated.close();
      }
    });

    it("recovers safely when carrying recurring Today order across corrupted legacy order keys", () => {
      const dated = new B4WorkCore(":memory:", {
        clock: () => new Date("2026-12-22T10:00:00"),
      });
      try {
        const rep = dated.createItem({
          title: "Daily check",
          scheduledFor: "2026-12-22",
          repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
        });
        const tomorrowTask = dated.createItem({
          title: "Tomorrow task",
          scheduledFor: "2026-12-23",
        });

        // Inject corrupted legacy keys ("0" and "a10") directly into app_state.today_order
        dated.conn.db
          .prepare(
            `INSERT INTO app_state (key, value_json, updated_at)
             VALUES ('today_order', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
          )
          .run(
            JSON.stringify({
              "2026-12-22": { [rep.id]: "a10" },
              "2026-12-23": { [tomorrowTask.id]: "0" },
            }),
            dated.nowIso(),
          );

        // Completing the repeating item carries its Today order without crashing and assigns a valid key
        dated.updateItem(rep.id, { completedAt: dated.nowIso() });
        const spawned = dated
          .listItems({ scheduledFor: "2026-12-23", includeCompleted: false })
          .find((i) => i.title === "Daily check");
        expect(spawned).toBeDefined();

        const stored = JSON.parse(
          (
            dated.conn.db
              .prepare("SELECT value_json FROM app_state WHERE key = 'today_order'")
              .get() as { value_json: string }
          ).value_json,
        ) as Record<string, Record<string, string>>;
        const nextPos = stored["2026-12-23"]?.[spawned?.id ?? ""];
        expect(nextPos).toBeDefined();
        expect(isValidOrderKey(nextPos as string)).toBe(true);
      } finally {
        dated.close();
      }
    });
  });
});
