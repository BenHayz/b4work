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
    expect(latestChanges()).toEqual(["Status: To do → Done"]);

    core.updateItem(parent.id, {
      repeatRule: { frequency: "weekly", interval: 2, from: "scheduled" },
    });
    expect(latestChanges()).toEqual(["Repeat: none → Every 2 weeks"]);
    core.updateItem(parent.id, {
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
    const lost = core.createProposal({
      kind: "command",
      commandId: "items.update",
      title: "Raise it",
      payload: { id: "no-such-item", priority: "high" },
      requestedBy: "codex",
    });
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
    expect(
      summaries.filter(
        (summary) =>
          !summary.endsWith("to Intake") &&
          !summary.startsWith('Added Space "Personal"') &&
          !summary.startsWith('Created list "General"') &&
          !summary.startsWith('Created list "Inbox"') &&
          !summary.startsWith('Added list "General"') &&
          !summary.startsWith('Added list "Inbox"'),
      ),
    ).toEqual([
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

  describe("plain-language item summaries, batch rollups, enriched batch events, and History chat filters (#144)", () => {
    it("writes plain-language summaries for item updates and sums up multi-change agent chats disappearance-first", () => {
      const fixedCore = new B4WorkCore(":memory:", {
        clock: () => new Date("2026-12-22T10:00:00.000Z"),
      });
      try {
        const { space: shop, statuses } = fixedCore.createSpace({
          name: "Shop",
          template: "project",
        });
        const done = statuses.find((s) => s.group === "done");
        const canceled = statuses.find((s) => s.group === "canceled");
        const orderBags = fixedCore.createItem({ title: "Order bags" });
        const coffee = fixedCore.createItem({
          spaceId: shop.id,
          title: "Clean the coffee machine",
        });
        const shelf = fixedCore.createItem({ spaceId: shop.id, title: "Paint the shelf" });
        const stock = fixedCore.createItem({ spaceId: shop.id, title: "Count the stock" });
        const lamp = fixedCore.createItem({ spaceId: shop.id, title: "Return the wrong lamp" });
        const present = fixedCore.createItem({
          spaceId: shop.id,
          title: "Birthday present for Robin",
        });

        const chatOpts: MutationOptions = {
          actor: { type: "agent", id: "claude-code" },
          batchId: "chat-batch-9",
          threadId: "chat-thread-9",
        };

        // Recreate the exact 9-change chat from #144
        fixedCore.updateItem(
          orderBags.id,
          { spaceId: shop.id, scheduledFor: "2026-12-29" },
          chatOpts,
        );
        fixedCore.updateItem(coffee.id, { archivedAt: "2026-12-22T10:00:00.000Z" }, chatOpts);
        fixedCore.updateItem(
          shelf.id,
          { title: "Paint the shelf in the hall", description: "Two coats of white satin." },
          chatOpts,
        );
        fixedCore.createItem({ spaceId: shop.id, title: "Buy a brush" }, chatOpts);
        fixedCore.createItem({ spaceId: shop.id, title: "Measure the shelf" }, chatOpts);
        fixedCore.updateItem(stock.id, { statusId: done?.id }, chatOpts);
        fixedCore.createItemComment(
          { itemId: lamp.id, body: "Receipt is in the drawer.", kind: "note" },
          chatOpts,
        );
        fixedCore.updateItem(present.id, { scheduledFor: "2027-01-05" }, chatOpts);
        const shelfPlan = fixedCore.createPage(
          { spaceId: shop.id, title: "Shelf plan", contentMd: "Measurements" },
          chatOpts,
        );

        const batches = fixedCore.listBatches({ actorType: "agent", limit: 10 });
        const batch = batches.find((b) => b.batchId === "chat-batch-9");
        expect(batch?.summary).toBe("Finished 1, archived 1, added 3, changed 3, commented on 1");
        expect(batch?.threadId).toBe("chat-thread-9");
        expect(batch?.events.map((e) => e.summary)).toEqual([
          'Moved "Order bags" to Shop',
          'Archived "Clean the coffee machine"',
          'Renamed "Paint the shelf in the hall"',
          'Added "Buy a brush"',
          'Added "Measure the shelf"',
          'Finished "Count the stock"',
          'Commented on "Return the wrong lamp": Receipt is in the drawer.',
          'Planned "Birthday present for Robin" for Tue, Jan 5, 2027',
          'Created page "Shelf plan"',
        ]);

        // Enriched events carry History-style FieldChanges and live page spaceId
        const orderEvent = batch?.events[0];
        expect(orderEvent?.changes).toEqual(
          expect.arrayContaining([
            { field: "spaceId", label: "Space", before: "Personal", after: "Shop" },
            { field: "scheduledFor", label: "Scheduled", before: null, after: "2026-12-29" },
          ]),
        );
        const shelfEvent = batch?.events[2];
        expect(shelfEvent?.changes).toEqual(
          expect.arrayContaining([
            {
              field: "title",
              label: "Title",
              before: "Paint the shelf",
              after: "Paint the shelf in the hall",
            },
            {
              field: "description",
              label: "Notes",
              before: null,
              after: "Two coats of white satin.",
            },
          ]),
        );
        const pageEvent = batch?.events[8];
        expect(pageEvent).toMatchObject({
          entityType: "page",
          entityId: shelfPlan.id,
          spaceId: shop.id,
        });

        // Undoing one wrong change leaves the other 8 intact and exposes undoEventId for Redo
        const coffeeEvent = batch?.events[1];
        fixedCore.undoChange(coffeeEvent?.id ?? "");
        expect(fixedCore.getItem(coffee.id)?.archivedAt).toBeNull();
        expect(fixedCore.getItem(stock.id)?.completedAt).not.toBeNull();
        const refreshed = fixedCore
          .listBatches({ actorType: "agent", limit: 10 })
          .find((b) => b.batchId === "chat-batch-9");
        expect(refreshed?.undoableCount).toBe(8);
        expect(refreshed?.redoableCount).toBe(1);
        expect(refreshed?.events[1]).toMatchObject({
          isUndone: true,
          undoable: false,
          undoEventId: expect.any(String),
        });

        // Additional individual summary verbs: restore, reopen, cancel, put off, notes-only, and generic change
        fixedCore.updateItem(coffee.id, { archivedAt: "2026-12-22T10:01:00.000Z" });
        fixedCore.updateItem(coffee.id, { archivedAt: null });
        fixedCore.updateItem(stock.id, { completedAt: null });
        fixedCore.updateItem(lamp.id, { statusId: canceled?.id });
        fixedCore.updateItem(orderBags.id, { waitingOn: "date" });
        fixedCore.updateItem(orderBags.id, { description: "Paper bags only." });
        fixedCore.updateItem(orderBags.id, { priority: "high" });
        expect(fixedCore.listHistory({ limit: 6 }).map((e) => e.summary)).toEqual([
          'Changed "Order bags"',
          'Changed the notes of "Order bags"',
          'Put off "Order bags" to Later',
          'Canceled "Return the wrong lamp"',
          'Reopened "Count the stock"',
          'Brought "Clean the coffee machine" back from the archive',
        ]);

        // Filtering History by threadId returns only that chat; batchId returns only that batch
        const otherOpts: MutationOptions = {
          actor: { type: "agent", id: "codex" },
          batchId: "other-batch",
          threadId: "other-thread",
        };
        fixedCore.createItem({ spaceId: shop.id, title: "Unrelated item" }, otherOpts);
        expect(fixedCore.listHistory({ threadId: "chat-thread-9", limit: 50 })).toHaveLength(9);
        expect(
          fixedCore.listHistory({ batchId: "other-batch", limit: 50 }).map((e) => e.summary),
        ).toEqual(['Added "Unrelated item"']);

        // Legacy stored rows ("Created task ..." / "Created the Space ...") normalize on display
        fixedCore.conn.db
          .prepare(
            `INSERT INTO event_log (id, batch_id, actor_type, actor_id, action, entity_type, entity_id, summary, patch_before_json, patch_after_json, schema_version, created_at)
             VALUES (?, ?, 'user', 'local', ?, ?, ?, ?, NULL, NULL, 1, ?)`,
          )
          .run(
            "legacy-item-ev",
            "legacy-batch-1",
            "item.created",
            "item",
            "legacy-item-id",
            'Created task "Leaking roof"',
            "2026-12-22T10:02:00.000Z",
          );
        fixedCore.conn.db
          .prepare(
            `INSERT INTO event_log (id, batch_id, actor_type, actor_id, action, entity_type, entity_id, summary, patch_before_json, patch_after_json, schema_version, created_at)
             VALUES (?, ?, 'user', 'local', ?, ?, ?, ?, NULL, NULL, 1, ?)`,
          )
          .run(
            "legacy-space-ev",
            "legacy-batch-2",
            "space.created",
            "space",
            "legacy-space-id",
            'Created the Space "House"',
            "2026-12-22T10:03:00.000Z",
          );
        expect(
          fixedCore.listHistory({ batchId: "legacy-batch-1", limit: 5 }).map((e) => e.summary),
        ).toEqual(['Added "Leaking roof"']);
        expect(
          fixedCore.listHistory({ batchId: "legacy-batch-2", limit: 5 }).map((e) => e.summary),
        ).toEqual(['Added Space "House"']);

        // Space isolation in listBatches (#236): Space B's agent batch never leaks into Space A
        const { space: garden } = fixedCore.createSpace({ name: "Garden", template: "project" });
        fixedCore.createItem(
          { spaceId: garden.id, title: "Buy compost" },
          { actor: { type: "agent", id: "codex" }, batchId: "garden-only" },
        );
        expect(
          fixedCore.listBatches({ actorType: "agent", spaceId: shop.id }).map((b) => b.batchId),
        ).not.toContain("garden-only");
        expect(
          fixedCore.listBatches({ actorType: "agent", spaceId: garden.id }).map((b) => b.batchId),
        ).toEqual(["garden-only"]);
      } finally {
        fixedCore.close();
      }
    });

    it("refuses broken proposals upfront via rolled-back dry-run while still allowing failure if state changes later (#18)", () => {
      const commands = new CommandRegistry(core);
      const execute = (request: Proposal, options: MutationOptions) =>
        commands.execute(request.commandId, request.payload, options);
      const { space } = core.createSpace({ name: "Shop", template: "project" });
      core.createLabel({ spaceId: space.id, name: "Bug", color: "#ef4444" });
      core.createFieldDefinition({ spaceId: space.id, label: "Effort", type: "number" });

      const seqBefore = core.listEvents({ limit: 1 })[0]?.seq ?? 0;
      const eventsReceived: string[] = [];
      const stopListening = core.onEvent((ev) => eventsReceived.push(ev.summary));

      // 1. Invalid cycle dates refused upfront
      expect(() =>
        core.submitProposal(
          {
            kind: "command",
            commandId: "cycles.create",
            spaceId: space.id,
            title: "Add bad cycle",
            payload: {
              spaceId: space.id,
              name: "Backwards",
              startDate: "2026-12-28",
              endDate: "2026-12-21",
            },
            requestedBy: "claude-code",
          },
          execute,
        ),
      ).toThrow("A cycle can't end before it starts");

      // 2. Duplicate label refused upfront
      expect(() =>
        core.submitProposal(
          {
            kind: "command",
            commandId: "labels.create",
            spaceId: space.id,
            title: "Add Bug label",
            payload: { spaceId: space.id, name: "Bug" },
            requestedBy: "claude-code",
          },
          execute,
        ),
      ).toThrow('There is already a label "Bug"');

      // 3. Duplicate custom field refused upfront
      expect(() =>
        core.submitProposal(
          {
            kind: "command",
            commandId: "fields.create_definition",
            spaceId: space.id,
            title: "Add Effort field",
            payload: { spaceId: space.id, label: "Effort", type: "number" },
            requestedBy: "claude-code",
          },
          execute,
        ),
      ).toThrow('There is already a field "Effort"');

      // Zero proposals created, zero event_log changes, zero SSE events fired!
      expect(core.listProposals()).toEqual([]);
      expect(core.listEvents({ limit: 1 })[0]?.seq ?? 0).toBe(seqBefore);
      expect(eventsReceived).toEqual([]);

      // 4. Valid proposal succeeds dry-run without mutating the Space yet, and can still fail later if state changes
      const { proposal: pending } = core.submitProposal(
        {
          kind: "command",
          commandId: "labels.create",
          spaceId: space.id,
          title: "Add Urgent label",
          payload: { spaceId: space.id, name: "Urgent" },
          requestedBy: "claude-code",
        },
        execute,
      );
      expect(pending.status).toBe("pending");
      expect(core.listLabels({ spaceId: space.id }).map((l) => l.name)).toEqual(["Bug"]);

      // Human creates "Urgent" before approving -> approval now fails cleanly with the same reason
      core.createLabel({ spaceId: space.id, name: "Urgent" });
      const outcome = core.approveProposal(pending.id, execute);
      expect(outcome.proposal.status).toBe("failed");
      expect(outcome.proposal.error).toBe('There is already a label "Urgent"');
      stopListening();
    });
  });
});
