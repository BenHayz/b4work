import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FieldChange, Proposal } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandRegistry } from "../commands.ts";
import type { MutationOptions } from "../context.ts";
import { B4WorkCore } from "../index.ts";

describe("The history", () => {
  let dir: string;
  let core: B4WorkCore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b4work-history-"));
    core = new B4WorkCore(join(dir, "b4work.sqlite"));
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** The latest change as people read it, such as "Priority: none → high". */
  function latestChanges(): string[] {
    const describeChange = ({ label, before, after }: FieldChange) =>
      `${label}: ${before ?? "none"} → ${after ?? "none"}`;
    return core.listHistory({ limit: 1 })[0]?.changes.map(describeChange) ?? [];
  }

  it("says what a change did with names instead of ids, and leaves out what only B4Work uses", () => {
    const { space } = core.createSpace({ name: "Garden", template: "project" });
    core.createFieldDefinition({ spaceId: space.id, label: "Cost", type: "number" });
    const [todo, done] = ["todo", "done"].map((group) =>
      core.listStatuses(space.id).find((status) => status.group === group),
    );
    const parent = core.createItem({ spaceId: space.id, title: "Build a shed" });
    const label = core.createLabel({ name: "outside", color: "#10b981" });
    const item = core.createItem({ spaceId: space.id, title: "Buy wood", statusId: todo?.id });

    core.updateItem(item.id, {
      priority: "high",
      parentId: parent.id,
      labelIds: [label.id],
      scheduledFor: "2026-12-24",
      fields: { cost: 80 },
    });
    expect(latestChanges().sort()).toEqual([
      "Cost: none → 80",
      "Labels: None → outside",
      "Part of: none → Build a shed",
      "Priority: none → high",
      "Scheduled: none → 2026-12-24",
    ]);

    core.updateItem(item.id, { statusId: done?.id });
    expect(latestChanges()).toEqual([`Status: ${todo?.name} → ${done?.name}`]);

    core.updateItem(item.id, {
      repeatRule: { frequency: "weekly", interval: 2, from: "scheduled" },
    });
    expect(latestChanges()).toEqual(["Repeat: none → Every 2 weeks"]);
    core.updateItem(item.id, {
      repeatRule: { frequency: "weekly", interval: 2, from: "completion" },
    });
    expect(latestChanges()).toEqual([
      "Repeat: Every 2 weeks → Every 2 weeks, counted from the day it is done",
    ]);

    core.updateItem(item.id, { position: "zz" });
    expect(latestChanges()).toEqual([]);
  });

  it("names what was changed in the settings of a Space", () => {
    const { id } = core.createSpace({
      name: "Garden",
      template: "project",
      color: "#10b981",
    }).space;
    core.updateSpace(id, { color: "#ec4899", repoPath: "/Users/alex/garden" });
    expect(latestChanges()).toEqual([
      "Color: Green → Pink",
      "Project folder: none → /Users/alex/garden",
    ]);
    core.updateSpace(id, { color: "#123456" });
    expect(latestChanges()).toEqual(["Color: Pink → Another color"]);

    core.updateSpace(id, { settings: { agentInstructions: "Measure twice." } });
    expect(latestChanges()).toEqual(["Instructions for agents: none → Measure twice."]);
    const { template } = core.createSpaceItemTemplate({
      spaceId: id,
      name: "Plant",
      title: "Plant",
    });
    expect(latestChanges()).toEqual(["Templates: none → Plant"]);
    core.updateSpaceItemTemplate({ spaceId: id, templateId: template.id, title: "Plant a tree" });
    expect(latestChanges()).toEqual(["Templates: Plant → Plant (changed)"]);
    core.createSpaceItemTemplate({ spaceId: id, name: "Water", title: "Water" });
    expect(latestChanges()).toEqual(["Templates: Plant → Plant, Water"]);

    core.deleteSpace(id);
    expect(core.listHistory({ limit: 1 })[0]?.summary).toBe('Deleted the Space "Garden"');
  });

  it("shows the part of a long text that changed, and marks where it was cut off", () => {
    const intro = "Bring the size of the back wall. The door is 80 cm. ";
    const outro = " Ask if they deliver it on a Saturday morning in March.";
    const item = core.createItem({ title: "Buy wood", description: `${intro}Pine.${outro}` });
    core.updateItem(item.id, { description: `${intro}Oak.${outro}` });
    expect(latestChanges()).toEqual([
      "Notes: …all. The door is 80 cm. Pine. Ask if they deliver it… → …all. The door is 80 cm. Oak. Ask if they deliver it…",
    ]);

    const page = core.createPage({ title: "Shed", contentMd: `${intro}Pine.${outro}` });
    core.updatePage(page.id, { contentMd: `${intro}Pine. Or oak.${outro}` });
    expect(latestChanges()).toEqual([
      "Content: …he door is 80 cm. Pine. Ask if they deliver it o… → …he door is 80 cm. Pine. Or oak. Ask if they deliver it o…",
    ]);
  });

  it("summarizes multi-place page and item note changes in History (#252)", () => {
    const logLines = [
      "Phone of the shop: 0113 496 0099",
      "Door code: ask Robin",
      "",
      "## 2026-01-05 - Noa",
      "Brought timber.",
      "",
      "## 2026-01-06 - Robin",
      "Checked the heater.",
      "",
      "## 2026-01-07 - Noa",
      "Fixed the shelf.",
      "",
      "## 2026-01-08 - Robin",
      "Ordered screws.",
    ];
    const logPage = core.createPage({ title: "Log A", contentMd: logLines.join("\n") });
    const shortenedLog = [
      "Phone of the shop: 0113 496 0055",
      "Door code: ask Robin",
      "",
      "## 2026-01-05 - Noa",
      "Brought timber.",
      "",
      "## 2026-01-07 - Noa",
      "Fixed the shelf.",
    ].join("\n");
    core.updatePage(logPage.id, { contentMd: shortenedLog });
    expect(core.listHistory({ limit: 1 })[0]?.changes).toEqual([
      {
        field: "contentMd",
        label: "Content",
        before: null,
        after: "3 places changed, 7 lines removed, 1 added",
      },
    ]);

    const van = core.createItem({
      title: "Return the van",
      description: [
        "Due 6 pm at the north depot.",
        "- [ ] Sweep the back",
        "- [ ] Fill the tank",
        "- [ ] Leave the key at the office",
        "The deposit of 200 comes back only with the paper that is in the glove box.",
      ].join("\n"),
    });
    core.updateItem(van.id, {
      description: [
        "Due 7 pm at the north depot.",
        "- [ ] Sweep the back",
        "- [ ] Fill the tank",
      ].join("\n"),
    });
    expect(core.listHistory({ limit: 1 })[0]?.changes).toEqual([
      {
        field: "description",
        label: "Notes",
        before: null,
        after: "2 places changed, 3 lines removed, 1 added",
      },
    ]);

    // Pure append at end stays compact without printing the old text
    core.updatePage(logPage.id, {
      contentMd: `${shortenedLog}\n\n## 2026-01-09 - Noa\nCleaned up.`,
    });
    expect(core.listHistory({ limit: 1 })[0]?.changes).toEqual([
      {
        field: "contentMd",
        label: "Adds",
        before: null,
        after: "## 2026-01-09 - Noa Cleaned up.",
      },
    ]);
  });

  it("shows an undone change the other way around", () => {
    const item = core.createItem({ title: "Buy wood" });
    core.updateItem(item.id, { priority: "high" });
    const [change] = core.listHistory({ limit: 1 });
    core.undoEvent(change?.id ?? "");

    expect(latestChanges()).toEqual(["Priority: high → none"]);
    const [undo, undone] = core.listHistory({ limit: 2 });
    expect(undo).toMatchObject({ action: "event.undone", undoable: true });
    expect(undone).toMatchObject({ id: change?.id, isUndone: true, undoable: false });
  });

  it("goes further back from the oldest change you have", () => {
    for (const title of ["One", "Two", "Three", "Four"]) core.createItem({ title });
    const newest = core.listHistory({ limit: 2, entityType: "item" });
    const older = core.listHistory({
      limit: 2,
      entityType: "item",
      beforeSeq: newest.at(-1)?.seq,
    });
    expect([...newest, ...older].map((entry) => entry.summary)).toEqual([
      'Added "Four" to Intake',
      'Added "Three" to Intake',
      'Added "Two" to Intake',
      'Added "One" to Intake',
    ]);
  });

  it("says plainly what happened to an agent's request, and what is allowed without asking", () => {
    const commands = new CommandRegistry(core);
    const execute = (request: Proposal, options: MutationOptions) =>
      commands.execute(request.commandId, request.payload, options);
    const ask = (title: string, commandId: string, payload: Record<string, unknown>) =>
      core.submitProposal(
        { kind: "command", commandId, title, payload, requestedBy: "codex" },
        execute,
      ).proposal;

    const pay = ask("Pay the bill", "items.create", { title: "Pay the bill" });
    const tidy = ask("Tidy up", "items.create", { title: "Old notes" });
    const lost = ask("Raise it", "items.update", { id: "no-such-item", priority: "high" });
    core.approveProposal(pay.id, execute);
    core.rejectProposal(tidy.id);
    core.approveProposal(lost.id, execute);
    const rule = core.createStandingOrder({
      name: "codex may add items anywhere",
      enabled: true,
      commandId: "items.create",
      actorId: "codex",
      maxPerHour: 20,
    });
    ask("Call the bank", "items.create", { title: "Call the bank" });
    core.updateStandingOrder(rule.id, { maxPerHour: 5 });
    core.deleteStandingOrder(rule.id);

    const summaries = core.listHistory({ limit: 50 }).map((entry) => entry.summary);
    expect(summaries.filter((summary) => !summary.endsWith("to Intake"))).toEqual([
      'No longer allowed without asking: "codex may add items anywhere"',
      'Changed what is allowed without asking: "codex may add items anywhere"',
      'Approved "Call the bank" without asking ("codex may add items anywhere")',
      'Requested "Call the bank"',
      'Allowed without asking: "codex may add items anywhere"',
      'Approved "Raise it", but it failed: Item not found: no-such-item',
      'Rejected "Tidy up"',
      'Approved "Pay the bill"',
      'Requested "Raise it"',
      'Requested "Tidy up"',
      'Requested "Pay the bill"',
    ]);
  });

  it("says plainly what happened to a module, a routine and an item with subtasks", () => {
    const { space } = core.createSpace({ name: "Garden", template: "project" });
    core.setModuleConfig("habits", { globalMode: "per_space" });
    core.setModuleConfig("habits", { enabled: true, spaceId: space.id });
    core.setModuleConfig("habits", { enabled: null, spaceId: space.id });
    core.setModuleConfig("habits", { globalMode: "disabled" });
    core.updateRoutine("routine-daily-backup", { enabled: false });
    expect(core.listHistory({ limit: 5 }).map((entry) => entry.summary)).toEqual([
      'Turned off "Daily backup"',
      "Turned off Habits",
      'Reset Habits in "Garden"',
      'Turned on Habits in "Garden"',
      "Set Habits to Per Space",
    ]);

    const shed = core.createItem({ title: "Build a shed" });
    core.createItem({ title: "Buy wood", parentId: shed.id });
    core.deleteItem(shed.id, { batchId: "delete-shed" });
    expect(core.listBatches({ limit: 1 })[0]).toMatchObject({
      batchId: "delete-shed",
      eventCount: 2,
      summary: 'Deleted "Build a shed" (+1 subtask)',
    });
  });

  describe("undoing a change together with what it brought along", () => {
    let spaceId: string;

    beforeEach(() => {
      spaceId = core.createSpace({ name: "Garden", template: "project" }).space.id;
    });

    /** Undoes the latest change that is described like this. */
    function undo(summary: string) {
      const change = core.listHistory({ limit: 50 }).find((entry) => entry.summary === summary);
      if (!change) throw new Error(`Nothing in the history says: ${summary}`);
      return core.undoChange(change.id);
    }

    it("gives a label back to its items, and can take it away again", () => {
      const label = core.createLabel({ name: "outside", color: "#10b981" });
      const other = core.createLabel({ name: "loud", color: "#ef4444" });
      const items = ["Build a shed", "Buy wood"].map((title) =>
        core.createItem({ spaceId, title, labelIds: [label.id, other.id] }),
      );
      const labelIds = () => items.map(({ id }) => core.getItem(id)?.labelIds.length);

      core.deleteLabel(label.id);
      expect(labelIds()).toEqual([1, 1]);

      expect(undo('Deleted the label "outside"')).toMatchObject({
        event: { summary: 'Undid: Deleted the label "outside"' },
        keptCount: 0,
      });
      expect(labelIds()).toEqual([2, 2]);

      undo('Undid: Deleted the label "outside"');
      expect(core.listLabels().map(({ name }) => name)).toEqual(["loud"]);
      expect(labelIds()).toEqual([1, 1]);

      undo('Redid: Deleted the label "outside"');
      expect(labelIds()).toEqual([2, 2]);
    });

    it("brings back the subtasks of an item, but not those that were deleted before", () => {
      const shed = core.createItem({ spaceId, title: "Build a shed" });
      const [wood, paint] = ["Buy wood", "Buy paint"].map((title) =>
        core.createItem({ spaceId, title, parentId: shed.id }),
      );
      const oak = core.createItem({ spaceId, title: "Ask for oak", parentId: wood?.id });
      core.deleteItem(paint?.id ?? "");
      core.deleteItem(shed.id);

      undo('Deleted "Build a shed" (+2 subtasks)');
      const isThere = [shed, wood, oak, paint].map((item) => !!core.getItem(item?.id ?? ""));
      expect(isThere).toEqual([true, true, true, false]);
    });

    it("puts items back into their status, and leaves those alone that changed since", () => {
      const [todo, doing] = ["todo", "in_progress"].map((group) =>
        core.listStatuses(spaceId).find((status) => status.group === group),
      );
      const items = ["Build a shed", "Buy wood", "Buy paint"].map((title) =>
        core.createItem({ spaceId, title, statusId: doing?.id }),
      );
      core.deleteStatus(doing?.id ?? "", todo?.id);
      const done = core.listStatuses(spaceId).find((status) => status.group === "done");
      core.updateItem(items[1]?.id ?? "", { statusId: done?.id });

      expect(undo('Deleted the status "In Progress"').keptCount).toBe(1);
      const statuses = items.map(({ id }) => core.getItem(id)?.statusId);
      expect(statuses).toEqual([doing?.id, done?.id, doing?.id]);
    });

    it("puts items back into a cycle that was deleted or finished, but not for a new name", () => {
      const addCycle = (name: string, startDate: string, endDate: string) =>
        core.createCycle({ spaceId, name, startDate, endDate });
      const cycle = addCycle("December", "2026-12-14", "2026-12-27");
      const next = addCycle("January", "2027-01-04", "2027-01-17");
      const item = core.createItem({ spaceId, title: "Build a shed", cycleId: cycle.id });
      const cycleId = () => core.getItem(item.id)?.cycleId;

      core.finishCycle(cycle.id, { moveOpenItemsTo: next.id });
      expect(cycleId()).toBe(next.id);
      undo('Finished cycle "December"');
      expect(cycleId()).toBe(cycle.id);

      core.deleteCycle(cycle.id);
      undo('Deleted cycle "December"');
      expect(cycleId()).toBe(cycle.id);

      // An agent can use one batch for changes that have nothing to do with each other
      const options = { actor: { type: "agent", id: "claude-code" }, batchId: "a day" } as const;
      core.updateItem(item.id, { cycleId: next.id }, options);
      core.updateCycle(cycle.id, { name: "Advent" }, options);
      undo(core.listHistory({ limit: 1 })[0]?.summary ?? "");
      expect(core.getCycle(cycle.id)?.name).toBe("December");
      expect(cycleId()).toBe(next.id);
    });

    it("changes the links to a page back together with its name", () => {
      const page = core.createPage({ title: "Shed", contentMd: "Six by four." });
      const [plan, ideas] = ["Plan", "Ideas"].map((title) =>
        core.createPage({ title, contentMd: "First the [[Shed]]." }),
      );
      const item = core.createItem({ title: "Buy wood", description: "See [[Shed]]." });
      core.updatePageWithRefactor(page.id, { title: "Garden shed", refactorWikiLinks: true });
      core.updatePage(ideas?.id ?? "", { contentMd: "First the [[Garden shed]], then a pond." });

      expect(undo('Updated page "Garden shed"').keptCount).toBe(1);
      expect(core.getPage(page.id)?.title).toBe("Shed");
      expect(core.getPage(plan?.id ?? "")?.contentMd).toBe("First the [[Shed]].");
      expect(core.getItem(item.id)?.description).toBe("See [[Shed]].");
      // Someone wrote more here in the meantime, and that may not get lost
      expect(core.getPage(ideas?.id ?? "")?.contentMd).toContain("then a pond");
    });
  });
});
