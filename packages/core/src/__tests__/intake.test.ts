import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";

describe("Intake", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => core.close());

  const inIntake = () => core.listItems({ intakeOnly: true }).map((i) => i.title);

  it("keeps an item in the configured Inbox list until triaged out, scheduled, or put off until later", () => {
    const { space } = core.createSpace({ name: "Garden", template: "project" });
    const titles = ["Sow peas", "Buy string", "Learn to graft", "Fix the hose"];
    const [peas, string, graft, hose] = titles.map((title) => core.createItem({ title }).id);

    // Untargeted Intake captures auto-configure an Inbox list inside Personal (never hijacking Garden)
    const inboxListId = core.readInboxListId();
    expect(inboxListId).toBeTruthy();
    const personalSpace = core.listSpaces().find((s) => s.slug === "personal");
    expect(personalSpace).toBeTruthy();
    expect(core.getItem(peas ?? "")?.spaceId).toBe(personalSpace?.id);
    expect(core.getItem(peas ?? "")?.listId).toBe(inboxListId);

    // Other changes decide nothing yet
    core.updateItem(hose ?? "", { priority: "high", dueAt: "2026-12-30" });
    expect(inIntake().sort()).toEqual([...titles].sort());
    // Legacy `type: "intake"` query remains compatible
    expect(
      core
        .listItems({ type: "intake" })
        .map((i) => i.title)
        .sort(),
    ).toEqual([...titles].sort());

    // Explicitly triaging into the same Space (Personal) moves from Inbox -> default non-inbox list (General)
    core.updateItem(peas ?? "", { spaceId: personalSpace?.id });
    expect(core.getItem(peas ?? "")?.listId).not.toBe(inboxListId);
    // Moving to another Space also removes from Intake
    core.updateItem(peas ?? "", { spaceId: space.id });
    expect(core.getItem(peas ?? "")?.spaceId).toBe(space.id);

    core.updateItem(string ?? "", { scheduledFor: core.todayDateKey() });
    core.updateItem(graft ?? "", { waitingOn: "date" });
    expect(inIntake()).toEqual(["Fix the hose"]);
    expect(core.getItem(string ?? "")?.type).toBe("task");

    // Creating directly with waitingOn: "date" goes to the default non-inbox list (Later, not Intake)
    const createdLater = core.createItem({ title: "Read book", waitingOn: "date" });
    expect(createdLater.type).toBe("task");
    expect(createdLater.listId).not.toBe(inboxListId);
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

  it("supports changing the default inbox list via config and enforces strict Space root + page listId", () => {
    const { space: work } = core.createSpace({ name: "Work", template: "project" });
    const triage = core.createList({ spaceId: work.id, name: "Triage" });

    core.setInboxListId(triage.id);
    expect(core.getBootstrap().inboxListId).toBe(triage.id);

    const captured = core.createItem({ title: "Review RFC" });
    expect(captured.spaceId).toBe(work.id);
    expect(captured.listId).toBe(triage.id);
    expect(inIntake()).toEqual(["Review RFC"]);

    // Pages belong strictly to a Space and optionally attach to a same-Space List
    const doc = core.createPage({ spaceId: work.id, listId: triage.id, title: "Triage playbook" });
    expect(doc.spaceId).toBe(work.id);
    expect(doc.listId).toBe(triage.id);
    expect(core.listPages({ spaceId: work.id, listId: triage.id }).map((p) => p.id)).toEqual([
      doc.id,
    ]);

    // Clearing spaceId on Item, Page, or Habit is rejected
    expect(() => core.updateItem(captured.id, { spaceId: null as unknown as string })).toThrow(
      /Every item must belong to a Space/i,
    );
    expect(() => core.updatePage(doc.id, { spaceId: null as unknown as string })).toThrow(
      /Every page must belong to a Space/i,
    );
    core.setModuleConfig("habits", { spaceId: work.id, enabled: true });
    const habit = core.createHabit({ spaceId: work.id, title: "Daily standup prep" });
    expect(() => core.updateHabit(habit.id, { spaceId: null as unknown as string })).toThrow(
      /Every habit must belong to a Space/i,
    );
  });
});
