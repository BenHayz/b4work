import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Intake", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const inIntake = () => core.listItems({ spaceId: null, type: "intake" }).map((i) => i.title);

  it("keeps an item until it has a Space, a day, or is put off until later", () => {
    const { space } = core.createSpace({ name: "Garden", template: "project" });
    const titles = ["Sow peas", "Buy string", "Learn to graft", "Fix the hose"];
    const [peas, string, graft, hose] = titles.map((title) => core.createItem({ title }).id);

    // Other changes decide nothing yet
    core.updateItem(hose ?? "", { priority: "high", dueAt: "2026-12-30" });
    expect(inIntake().sort()).toEqual([...titles].sort());

    core.updateItem(peas ?? "", { spaceId: space.id });
    core.updateItem(string ?? "", { scheduledFor: core.todayDateKey() });
    core.updateItem(graft ?? "", { waitingOn: "date" });
    expect(inIntake()).toEqual(["Fix the hose"]);
    expect(core.getItem(string ?? "")?.type).toBe("task");

    // Creating directly with waitingOn: "date" follows the same rule
    const createdLater = core.createItem({ title: "Read book", waitingOn: "date" });
    expect(createdLater.type).toBe("task");
    expect(inIntake()).toEqual(["Fix the hose"]);
  });

  it("gets an item back when that is undone", () => {
    const item = core.createItem({ title: "Buy string" });
    const { batchId } = core.bulkUpdateItems({
      ids: [item.id],
      patch: { scheduledFor: core.todayDateKey() },
    });
    expect(inIntake()).toEqual([]);
    core.undoBatch(batchId);
    expect(inIntake()).toEqual(["Buy string"]);
  });
});
