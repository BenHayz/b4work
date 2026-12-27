import type { Item, RepeatRule } from "@b4work/contracts";
import { comingDates } from "@b4work/contracts/recurrence";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

const START = "2026-12-22";
const END = "2027-07-31";

describe("Items that repeat", () => {
  let core: B4WorkCore;
  let today: string;

  beforeEach(() => {
    today = START;
    core = new B4WorkCore(":memory:", { clock: () => new Date(`${today}T10:00:00`) });
  });

  afterEach(() => core.close());

  /** The days it comes back on when someone does it each time on its day, or today if it is late. */
  function doItEachTime(first: Item): string[] {
    const days: string[] = [];
    for (let item = first; ; ) {
      if (item.scheduledFor && item.scheduledFor > today) today = item.scheduledFor;
      core.updateItem(item.id, { completedAt: new Date(`${today}T10:00:00`).toISOString() });
      const [next, ...others] = core.listItems({ repeating: true, includeCompleted: false });
      expect(others).toEqual([]);
      if (!next?.scheduledFor) throw new Error("It should come back");
      if (next.scheduledFor > END) return days;
      days.push(next.scheduledFor);
      item = next;
    }
  }

  const rules: Array<Omit<RepeatRule, "from">> = [
    { frequency: "daily", interval: 5 },
    { frequency: "weekdays", interval: 1 },
    { frequency: "weekdays", interval: 3 },
    { frequency: "weekly", interval: 1 },
    { frequency: "weekly", interval: 3 },
    { frequency: "monthly", interval: 1 },
    { frequency: "monthly", interval: 2 },
  ];

  it.each(rules)(
    "come back on the days that the calendar shows ($interval, $frequency)",
    (rule) => {
      for (const day of ["2026-11-14", "2026-12-20", START, "2026-12-24", "2026-12-31"]) {
        today = START;
        core.createItem({ title: "Something without an end", type: "task", scheduledFor: day });
        const item = core.createItem({
          title: "Water the plants",
          type: "task",
          scheduledFor: day,
          repeatRule: { ...rule, from: "scheduled" },
        });
        const expected = comingDates(item, { from: START, to: END, todayKey: START });
        expect(expected.length).toBeGreaterThan(2);
        expect(doItEachTime(item)).toEqual(expected);
        for (const { id } of core.listItems({ repeating: true })) core.deleteItem(id);
      }
    },
  );
});
