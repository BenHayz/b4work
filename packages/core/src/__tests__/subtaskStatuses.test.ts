import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FieldChange, Status } from "@b4work/contracts";
import {
  currentSubtaskStatusChoice,
  itemStatusName,
  subtaskStatusChoices,
} from "@b4work/contracts/statuses";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../index.ts";

describe("Subtask plain status kinds in Spaces with custom stages (#148)", () => {
  let dir: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-subtask-statuses-"));
    core = new B4WorkCore(join(dir, "b4work.sqlite"));
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Builds a Catering Space with Asked, Offer sent, Booked, Cooked, Paid (no Canceled). */
  function createCateringSpace(options: { defaultStage?: "Asked" | "Offer sent" } = {}) {
    const { space, statuses: initial } = core.createSpace({ name: "Catering", template: "blank" });
    const [todo, doing, done] = initial;
    if (!todo || !doing || !done) throw new Error("Expected blank template statuses");

    // Rename default blank statuses and add the rest to mirror custom event stages
    const offerSent = core.updateStatus(todo.id, { name: "Offer sent" });
    const booked = core.updateStatus(doing.id, { name: "Booked" });
    const paid = core.updateStatus(done.id, { name: "Paid" });
    const asked = core.createStatus({
      spaceId: space.id,
      name: "Asked",
      group: options.defaultStage === "Asked" ? "backlog" : "todo",
      isDefault: options.defaultStage === "Asked",
    });
    const cooked = core.createStatus({
      spaceId: space.id,
      name: "Cooked",
      group: "in_progress",
    });

    // Put Asked first, Offer sent second, Booked third, Cooked fourth, Paid fifth
    core.updateStatus(asked.id, { position: 0 });
    core.updateStatus(offerSent.id, { position: 1 });
    core.updateStatus(booked.id, { position: 2 });
    core.updateStatus(cooked.id, { position: 3 });
    core.updateStatus(paid.id, { position: 4 });
    if (options.defaultStage !== "Asked") {
      core.updateStatus(offerSent.id, { isDefault: true });
    }

    const byName = (name: string): Status => {
      const found = core.listStatuses(space.id).find((s) => s.name === name);
      if (!found) throw new Error(`Missing status ${name}`);
      return found;
    };

    return {
      space,
      statuses: core.listStatuses(space.id),
      asked: byName("Asked"),
      offerSent: byName("Offer sent"),
      booked: byName("Booked"),
      cooked: byName("Cooked"),
      paid: byName("Paid"),
    };
  }

  function formatChanges(changes: readonly FieldChange[]): string[] {
    return changes.map(
      ({ label, before, after }) => `${label}: ${before ?? "none"} → ${after ?? "none"}`,
    );
  }

  it("picks the first todo status for new subtasks and maps choices to the 4 plain kinds", () => {
    // When Asked (todo, pos 0) and Offer sent (todo, pos 1, default):
    // top-level items start in Offer sent, while subtasks start in Asked (first of todo).
    const { space, statuses, asked, offerSent, booked, cooked, paid } = createCateringSpace({
      defaultStage: "Offer sent",
    });

    const event = core.createItem({ spaceId: space.id, title: "Museum dinner" });
    expect(event.statusId).toBe(offerSent.id);
    expect(itemStatusName(event, offerSent)).toBe("Offer sent");

    const step = core.createItem({
      spaceId: space.id,
      parentId: event.id,
      title: "Confirm the date",
    });
    expect(step.statusId).toBe(asked.id);
    expect(itemStatusName(step, asked)).toBe("To do");

    // Creating a subtask with a secondary stage normalizes to the first status of that kind
    const van = core.createItem({
      spaceId: space.id,
      parentId: event.id,
      title: "Pack the van",
      statusId: cooked.id,
    });
    expect(van.statusId).toBe(booked.id);
    expect(itemStatusName(van, booked)).toBe("In progress");

    // Subtask choices omit custom stage names and omit Canceled when the Space lacks one
    const choices = subtaskStatusChoices(statuses);
    expect(choices.map((c) => [c.name, c.id])).toEqual([
      ["To do", asked.id],
      ["In progress", booked.id],
      ["Done", paid.id],
    ]);
    // Secondary stages resolve back to their plain kind choice
    expect(currentSubtaskStatusChoice(statuses, offerSent.id)?.id).toBe(asked.id);
    expect(currentSubtaskStatusChoice(statuses, cooked.id)?.id).toBe(booked.id);
  });

  it("omits backlog ('For later') from subtasks when Asked is backlog and defaults subtasks to first todo", () => {
    const { space, statuses, asked, offerSent, booked, paid } = createCateringSpace({
      defaultStage: "Asked",
    });

    const event = core.createItem({ spaceId: space.id, title: "Museum dinner" });
    expect(event.statusId).toBe(asked.id);

    const step = core.createItem({
      spaceId: space.id,
      parentId: event.id,
      title: "Confirm the date",
    });
    // First todo status (Offer sent), NOT backlog (Asked)
    expect(step.statusId).toBe(offerSent.id);
    expect(subtaskStatusChoices(statuses).map((c) => [c.name, c.id])).toEqual([
      ["To do", offerSent.id],
      ["In progress", booked.id],
      ["Done", paid.id],
    ]);
    // A legacy subtask sitting on Asked (backlog) still resolves to "To do"
    expect(currentSubtaskStatusChoice(statuses, asked.id)?.name).toBe("To do");
    expect(itemStatusName(step, asked)).toBe("To do");
  });

  it("formats subtask History and item timeline with plain kinds while keeping top-level stage names", () => {
    const { space, asked, offerSent, booked, paid } = createCateringSpace({
      defaultStage: "Offer sent",
    });
    const event = core.createItem({ spaceId: space.id, title: "Museum dinner" });
    const step = core.createItem({
      spaceId: space.id,
      parentId: event.id,
      title: "Confirm the date",
    });

    // Top-level event uses Space stage names
    core.updateItem(event.id, { statusId: booked.id });
    expect(formatChanges(core.listHistory({ limit: 1 })[0]?.changes ?? [])).toEqual([
      "Status: Offer sent → Booked",
    ]);
    core.updateItem(event.id, { completedAt: core.nowIso() });
    expect(formatChanges(core.listHistory({ limit: 1 })[0]?.changes ?? [])).toEqual([
      "Status: Booked → Paid",
    ]);

    // Subtask uses plain status kinds ("To do → Done", never "Offer sent → Paid")
    core.updateItem(step.id, { completedAt: core.nowIso() });
    expect(core.getItem(step.id)?.statusId).toBe(paid.id);
    expect(formatChanges(core.listHistory({ limit: 1 })[0]?.changes ?? [])).toEqual([
      "Status: To do → Done",
    ]);

    // Item timeline ("Show history") agrees
    const timelineEvents = core
      .getItemTimeline(step.id)
      .entries.filter((e) => e.entryType === "event");
    const completionEntry = timelineEvents.at(-1);
    expect(formatChanges(completionEntry?.changes ?? [])).toEqual(["Status: To do → Done"]);

    // Undo also formats with plain kinds
    const completeEventId = core.listHistory({ limit: 1 })[0]?.id ?? "";
    core.undoEvent(completeEventId);
    expect(formatChanges(core.listHistory({ limit: 1 })[0]?.changes ?? [])).toEqual([
      "Status: Done → To do",
    ]);

    // Re-completing then detaching ("Make an item of its own") preserves historical plain-kind
    // formatting for earlier subtask events while subsequent standalone changes use stage names.
    core.updateItem(step.id, { statusId: paid.id });
    core.updateItem(step.id, { parentId: null });
    core.updateItem(step.id, { statusId: offerSent.id });

    const history = core.listHistory({ entityType: "item", limit: 10 });
    const stepHistory = history
      .filter(
        (entry) => entry.entityId === step.id && entry.changes.some((c) => c.field === "statusId"),
      )
      .map((entry) => formatChanges(entry.changes));
    expect(stepHistory[0]).toEqual(["Status: Paid → Offer sent"]);
    expect(stepHistory[1]).toEqual(["Status: To do → Done"]);
    expect(asked.id).toBeTruthy();
  });

  it("uses plain kinds for recurring, template, and duplicated subtasks and survives status deletion", () => {
    const { space, asked, offerSent, booked, paid } = createCateringSpace({
      defaultStage: "Offer sent",
    });

    // Template subtasks start in first todo (Asked), while parent starts in default (Offer sent)
    const { template } = core.createSpaceItemTemplate({
      spaceId: space.id,
      name: "Event",
      title: "New catering event",
      subtasks: ["Confirm the date", "Pack the van"],
    });
    const instantiated = core.instantiateItemTemplate({
      spaceId: space.id,
      templateId: template.id,
    });
    expect(instantiated.item.statusId).toBe(offerSent.id);
    expect(instantiated.subtasks.map((s) => s.statusId)).toEqual([asked.id, asked.id]);

    // Recurring completion respawns subtasks in first todo (Asked)
    const recurring = core.createItem({
      spaceId: space.id,
      title: "Weekly tasting",
      scheduledFor: "2026-12-22",
      repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
    });
    const recurringSub = core.createItem({
      spaceId: space.id,
      parentId: recurring.id,
      title: "Prep menu",
      statusId: paid.id,
    });
    core.updateItem(recurring.id, { completedAt: core.nowIso() });
    const nextEvent = core
      .listItems({ spaceId: space.id, topLevelOnly: true })
      .find((i) => i.title === "Weekly tasting" && i.id !== recurring.id);
    expect(nextEvent).toBeTruthy();
    const nextSubs = core.listSubtasks(nextEvent?.id ?? "");
    expect(nextSubs.map((s) => s.statusId)).toEqual([asked.id]);

    // Duplicating with a done subtask resets the copied subtask to first todo (Asked)
    const dup = core.duplicateItem({ id: recurring.id, includeSubtasks: true });
    expect(dup.subtasks[0]?.statusId).toBe(asked.id);

    // Deleting the first todo status (Asked) cleanly reassigns subtasks to Offer sent without error
    core.deleteStatus(asked.id, offerSent.id);
    expect(core.getItem(instantiated.subtasks[0]?.id ?? "")?.statusId).toBe(offerSent.id);
    expect(core.getItem(recurringSub.id)?.statusId).toBe(paid.id);

    // Proposal cards for subtasks show plain kinds, never custom stage names
    const proposal = core.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "Finish step",
      payload: { id: instantiated.subtasks[0]?.id, statusId: paid.id },
      spaceId: space.id,
      requestedBy: "codex",
    });
    const diff = core.computeProposalDiffs([proposal])[proposal.id];
    expect(diff?.fields).toContainEqual({
      field: "statusId",
      label: "Status",
      before: "To do",
      after: "Done",
    });
    expect(booked.id).toBeTruthy();
  });

  it("falls back cleanly when a Space has only backlog and done statuses (no todo)", () => {
    const { space, statuses } = core.createSpace({ name: "Someday", template: "blank" });
    const [todo, doing, done] = statuses;
    if (!todo || !doing || !done) throw new Error("Expected statuses");
    const parked = core.createStatus({
      spaceId: space.id,
      name: "Asked",
      group: "backlog",
      isDefault: true,
    });
    core.deleteStatus(todo.id, parked.id);
    core.deleteStatus(doing.id, parked.id);

    const parent = core.createItem({ spaceId: space.id, title: "Big event" });
    const step = core.createItem({ spaceId: space.id, parentId: parent.id, title: "Call venue" });
    expect(step.statusId).toBe(parked.id);

    const currentStatuses = core.listStatuses(space.id);
    expect(subtaskStatusChoices(currentStatuses).map((c) => [c.name, c.id])).toEqual([
      ["To do", parked.id],
      ["Done", done.id],
    ]);
    // Completing and reopening never gets stuck in Done
    core.updateItem(step.id, { completedAt: core.nowIso() });
    expect(core.getItem(step.id)?.statusId).toBe(done.id);
    core.updateItem(step.id, { completedAt: null });
    expect(core.getItem(step.id)?.statusId).toBe(parked.id);
  });
});
