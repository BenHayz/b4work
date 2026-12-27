import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Proposal } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import type { MutationOptions } from "../context.ts";
import { B4WorkError } from "../errors.ts";
import { commitWorkspaceImport } from "../importer.ts";
import { NON_UNDOABLE_USER_ACTIONS, REVERSIBLE_ACTIONS } from "../mappers.ts";

const AGENT: MutationOptions = { actor: { type: "agent", id: "codex" } };

describe("Issue #260 & #201: Partial batch undo, protected agent creations, and truthful ⌘Z", () => {
  let core: B4WorkCore;
  let commands: CommandRegistry;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 26, 10, 0, 0),
    });
    commands = new CommandRegistry(core);
  });

  afterEach(() => {
    core.close();
  });

  describe("Issue #260 — Partial batch undo", () => {
    it("undoes the remaining 24 of 25 archived items when 1 was already restored by hand (0 conflicts)", () => {
      const sp = core.createSpace({ name: "Home", template: "project" });
      const items = Array.from({ length: 25 }, (_, i) =>
        core.createItem({ spaceId: sp.space.id, title: `Task ${i + 1}` }),
      );

      const batchId = "agent-archive-25";
      const archivedAt = core.nowIso();
      for (const item of items) {
        core.updateItem(item.id, { archivedAt }, { ...AGENT, batchId });
      }
      expect(items.every((i) => core.getItem(i.id)?.archivedAt !== null)).toBe(true);

      // User manually brings back the first item
      const restoredByHand = items[0] as (typeof items)[number];
      core.updateItem(restoredByHand.id, { archivedAt: null });
      expect(core.getItem(restoredByHand.id)?.archivedAt).toBeNull();

      // Preview sees 24 undoable, 1 already back as before, 0 skipped conflicts
      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(25);
      expect(preview.undoableCount).toBe(24);
      expect(preview.alreadyRevertedCount).toBe(1);
      expect(preview.skipped).toEqual([]);
      expect(preview.keptCreated).toEqual([]);

      // Undo batch restores the remaining 24 cleanly
      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(24);
      expect(undone.totalCount).toBe(25);
      expect(undone.alreadyRevertedCount).toBe(1);
      expect(undone.skipped).toEqual([]);
      expect(undone.keptCreated).toEqual([]);
      expect(undone.events).toHaveLength(24);
      expect(items.every((i) => core.getItem(i.id)?.archivedAt === null)).toBe(true);

      // Redo re-archives ONLY the 24 that Undo all touched, leaving the hand-restored one active!
      const redone = core.redoBatch(batchId);
      expect(redone).toHaveLength(24);
      expect(core.getItem(restoredByHand.id)?.archivedAt).toBeNull();
      for (const other of items.slice(1)) {
        expect(core.getItem(other.id)?.archivedAt).not.toBeNull();
      }
    });

    it("undoes non-conflicting items and fields in a 9-item batch, preserves newer notes/dates, names kept items, and cycles undo -> redo -> undo", () => {
      const sp = core.createSpace({ name: "House", template: "project" });
      const items = [
        core.createItem({
          spaceId: sp.space.id,
          title: "Clean the cellar",
          description: "Start",
          priority: "low",
        }),
        core.createItem({
          spaceId: sp.space.id,
          title: "Buy paint",
          scheduledFor: "2026-12-26",
        }),
        ...Array.from({ length: 7 }, (_, i) =>
          core.createItem({
            spaceId: sp.space.id,
            title: `Chore ${i + 3}`,
            priority: "none",
          }),
        ),
      ];

      const batchId = "agent-triage-9";
      const cellar = items[0] as (typeof items)[number];
      const paint = items[1] as (typeof items)[number];

      // Agent updates all 9 items in one batch:
      // - Clean the cellar: priority + notes
      // - Buy paint: scheduledFor
      // - 7 others: priority
      core.updateItem(
        cellar.id,
        { priority: "high", description: "Agent notes" },
        { ...AGENT, batchId },
      );
      core.updateItem(paint.id, { scheduledFor: "2026-12-28" }, { ...AGENT, batchId });
      for (const other of items.slice(2)) {
        core.updateItem(other.id, { priority: "medium" }, { ...AGENT, batchId });
      }

      // User adds half a sentence to Clean the cellar's notes and moves Buy paint by a day
      core.updateItem(cellar.id, { description: "Agent notes. Check the lower shelves." });
      core.updateItem(paint.id, { scheduledFor: "2026-12-29" });

      // Preview reports exactly what will happen
      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(9);
      expect(preview.undoableCount).toBe(8); // 7 others + cellar's priority
      expect(preview.skipped.map((s) => s.title).sort()).toEqual(["Buy paint", "Clean the cellar"]);

      // Undo #1: reverts 7 others + cellar's priority, preserves cellar's notes and paint's date!
      const undo1 = core.undoBatch(batchId);
      expect(undo1.undoneCount).toBe(8);
      expect(undo1.totalCount).toBe(9);
      expect(undo1.skipped).toHaveLength(2);
      const cellarSkip = undo1.skipped.find((s) => s.id === cellar.id);
      const paintSkip = undo1.skipped.find((s) => s.id === paint.id);
      expect(cellarSkip?.partiallyReverted).toBe(true);
      expect(cellarSkip?.reason).toContain("Clean the cellar");
      expect(cellarSkip?.reason).toContain("Notes");
      expect(paintSkip?.partiallyReverted).toBe(false);
      expect(paintSkip?.reason).toBe("You have changed “Buy paint” since, so it stays as it is");

      // Verify DB state after Undo #1
      expect(core.getItem(cellar.id)?.priority).toBe("low");
      expect(core.getItem(cellar.id)?.description).toBe("Agent notes. Check the lower shelves.");
      expect(core.getItem(paint.id)?.scheduledFor).toBe("2026-12-29");
      for (const other of items.slice(2)) {
        expect(core.getItem(other.id)?.priority).toBe("none");
      }

      // Redo #1: redoes ONLY what was undone (7 others + cellar's priority), leaving notes & date untouched!
      const redo1 = core.redoBatch(batchId);
      expect(redo1).toHaveLength(8);
      expect(core.getItem(cellar.id)?.priority).toBe("high");
      expect(core.getItem(cellar.id)?.description).toBe("Agent notes. Check the lower shelves.");
      expect(core.getItem(paint.id)?.scheduledFor).toBe("2026-12-29");
      for (const other of items.slice(2)) {
        expect(core.getItem(other.id)?.priority).toBe("medium");
      }

      // Undo #2: full cycle works cleanly again!
      const undo2 = core.undoBatch(batchId);
      expect(undo2.undoneCount).toBe(8);
      expect(core.getItem(cellar.id)?.priority).toBe("low");
      expect(core.getItem(cellar.id)?.description).toBe("Agent notes. Check the lower shelves.");
      expect(core.getItem(paint.id)?.scheduledFor).toBe("2026-12-29");
      for (const other of items.slice(2)) {
        expect(core.getItem(other.id)?.priority).toBe("none");
      }
    });

    it("protects agent-created items and pages that the user edited since, deleting them only with explicit forceDeleteIds", () => {
      const sp = core.createSpace({ name: "Workshop", template: "project" });
      const batchId = "agent-created-batch";

      const untouched = core.createItem(
        { spaceId: sp.space.id, title: "Quick draft" },
        { ...AGENT, batchId },
      );
      const editedItem = core.createItem(
        { spaceId: sp.space.id, title: "Shelf plan" },
        { ...AGENT, batchId },
      );
      const editedPage = core.createPage(
        { spaceId: sp.space.id, title: "Lumber notes", contentMd: "Initial list" },
        { ...AGENT, batchId },
      );

      // User writes their own words into Shelf plan and Lumber notes
      core.updateItem(editedItem.id, { description: "My own words and measurements" });
      core.updatePage(editedPage.id, { contentMd: "Initial list\n- Cedar boards" });

      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(3);
      expect(preview.undoableCount).toBe(1);
      expect(preview.keptCreated.map((k) => k.title).sort()).toEqual([
        "Lumber notes",
        "Shelf plan",
      ]);

      // Default undoBatch trashes ONLY the untouched item and keeps both user-edited creations!
      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(1);
      expect(core.getItem(untouched.id)).toBeNull();
      expect(core.getItem(editedItem.id)?.description).toBe("My own words and measurements");
      expect(core.getPage(editedPage.id)?.contentMd).toBe("Initial list\n- Cedar boards");
      expect(undone.keptCreated).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: editedItem.id,
            entityType: "item",
            title: "Shelf plan",
            reason: "“Shelf plan” stays, because you have written on it",
          }),
          expect.objectContaining({
            id: editedPage.id,
            entityType: "page",
            title: "Lumber notes",
            reason: "“Lumber notes” stays, because you have written on it",
          }),
        ]),
      );

      // Agents are forbidden from passing forceDeleteIds
      expect(() => core.undoBatch(batchId, { ...AGENT, forceDeleteIds: [editedItem.id] })).toThrow(
        B4WorkError,
      );
      expect(core.getItem(editedItem.id)).not.toBeNull();

      // Human passes forceDeleteIds ("Delete it too") for Shelf plan -> only Shelf plan goes to Trash
      const forced = core.undoBatch(batchId, { forceDeleteIds: [editedItem.id] });
      expect(forced.undoneCount).toBe(1);
      expect(core.getItem(editedItem.id)).toBeNull();
      expect(core.getPage(editedPage.id)).not.toBeNull();
      expect(forced.keptCreated.map((k) => k.id)).toEqual([editedPage.id]);
    });

    it("preserves user-edited items and their imported Space during import undo", () => {
      const csv = "Title,Priority\nImported one,high\nImported two,low\n";
      const sp = core.createSpace({ name: "Import target", template: "project" });
      const res = commitWorkspaceImport(core, {
        format: "generic_csv",
        content: csv,
        targetSpaceId: sp.space.id,
      });
      const importedItems = core.listItems({ spaceId: sp.space.id });
      const one = importedItems.find((i) => i.title === "Imported one");
      const two = importedItems.find((i) => i.title === "Imported two");
      expect(one && two).toBeTruthy();
      if (!one || !two) return;

      // User writes notes on one imported item
      core.updateItem(two.id, { description: "Added after import" });

      const undone = core.undoBatch(res.batchId);
      expect(undone.undoneCount).toBe(1);
      expect(core.getItem(one.id)).toBeNull();
      expect(core.getItem(two.id)?.description).toBe("Added after import");
      expect(undone.keptCreated[0]?.title).toBe("Imported two");
    });

    it("names the item when a conflict still forces undo to refuse", () => {
      const item = core.createItem({ title: "Clean the cellar", description: "Old" });
      core.updateItem(item.id, { description: "Agent text" }, { ...AGENT, batchId: "single-b" });
      core.updateItem(item.id, { description: "My newer words" });

      // Batch undo where 0 of 1 can be undone refuses and names BOTH field and item
      expect(() => core.undoBatch("single-b")).toThrow(
        'Can\'t undo this: "Notes" on "Clean the cellar" was changed again later. Undo that first.',
      );

      // Single-event undo also names the item
      const batchEv = core.listEvents({ limit: 10 }).find((e) => e.batchId === "single-b");
      expect(batchEv).toBeDefined();
      if (batchEv) {
        expect(() => core.undoEvent(batchEv.id)).toThrow(
          'Can\'t undo this: "Notes" on "Clean the cellar" was changed again later. Undo that first.',
        );
      }
    });

    it("applies partial batch undo on ⌘Z after an approved multi-item proposal", () => {
      const run = (proposal: Proposal, options: MutationOptions) =>
        commands.execute(proposal.commandId, proposal.payload, options);

      const first = core.createItem({ title: "Alpha", priority: "none" });
      const second = core.createItem({ title: "Beta", priority: "none" });
      const p1 = core.createProposal({
        kind: "command",
        commandId: "items.update",
        title: "Raise Alpha",
        payload: { id: first.id, priority: "high" },
        requestedBy: "codex",
      });
      const p2 = core.createProposal({
        kind: "command",
        commandId: "items.update",
        title: "Raise Beta",
        payload: { id: second.id, priority: "high" },
        requestedBy: "codex",
      });

      core.approveSafeProposals({ proposalIds: [p1.id, p2.id] }, run);
      // Agent later changes Beta's priority to urgent (outside the approval batch)
      core.updateItem(second.id, { priority: "urgent" }, AGENT);

      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(undone?.kind).toBe("batch");
      if (undone && undone.status !== "not_undoable") {
        expect(undone.undoneCount).toBe(1);
        expect(undone.totalCount).toBe(2);
        expect(undone.skipped?.[0]?.title).toBe("Beta");
      }
      expect(core.getItem(first.id)?.priority).toBe("none");
      expect(core.getItem(second.id)?.priority).toBe("urgent");
    });

    it("skips redacted events in batch preview, partial batch undo, and ⌘Z", () => {
      const first = core.createItem({ title: "First", description: "initial-1" });
      const second = core.createItem({ title: "Second", description: "initial-2" });

      const batchId = "user-batch-with-redacted";
      core.updateItem(first.id, { description: "sensitive-token-123" }, { batchId });
      core.updateItem(second.id, { description: "normal update" }, { batchId });

      const firstEv = core
        .listEvents({ limit: 10 })
        .find((e) => e.batchId === batchId && e.entityId === first.id);
      expect(firstEv).toBeDefined();
      if (!firstEv) return;

      core.redactEvent(firstEv.id);

      // Preview and batch undo only include the non-redacted event
      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(1);
      expect(preview.undoableCount).toBe(1);
      expect(preview.skipped).toEqual([]);

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(1);
      expect(core.getItem(first.id)?.description).toBe("sensitive-token-123");
      expect(core.getItem(second.id)?.description).toBe("initial-2");

      // After the non-redacted event is undone, ⌘Z skips past the redacted batch cleanly
      const nextUndo = core.undoLatestUserAction();
      expect(nextUndo?.status).toBe("undone");
      expect(core.getItem(second.id)).toBeNull();
    });

    it("tolerates position-only drift during batch preview and partial batch undo", () => {
      const sp = core.createSpace({ name: "Board", template: "project" });
      const todo = sp.statuses.find((s) => s.group === "todo");
      const done = sp.statuses.find((s) => s.group === "done");
      expect(todo && done).toBeTruthy();
      if (!todo || !done) return;

      const a = core.createItem({ spaceId: sp.space.id, title: "Card A", statusId: todo.id });
      const b = core.createItem({ spaceId: sp.space.id, title: "Card B", statusId: todo.id });

      const batchId = "bulk-finish-board";
      core.updateItem(a.id, { statusId: done.id }, { ...AGENT, batchId });
      core.updateItem(b.id, { statusId: done.id }, { ...AGENT, batchId });

      // Drag Card A inside Done (position-only change)
      core.reorderItems({ moves: [{ id: a.id, statusId: done.id, position: "z9" }] });

      // Preview and undoBatch succeed with 0 conflicts (position drift tolerated!)
      const preview = core.previewUndoBatch(batchId);
      expect(preview.totalCount).toBe(2);
      expect(preview.undoableCount).toBe(2);
      expect(preview.skipped).toEqual([]);

      const undone = core.undoBatch(batchId);
      expect(undone.undoneCount).toBe(2);
      expect(undone.skipped).toEqual([]);
      expect(core.getItem(a.id)?.statusId).toBe(todo.id);
      expect(core.getItem(b.id)?.statusId).toBe(todo.id);
    });
  });

  describe("Issue #201 — Undoable Today reorder, undoable sidebar pins, and non-undoable ⌘Z stop", () => {
    it("undoes and redoes a Today drag reorder with ⌘Z without touching an earlier urgent item", () => {
      const today = core.todayDateKey();
      const rent = core.createItem({ title: "Pay the rent", priority: "none" });
      const alice = core.createItem({ title: "Alice", scheduledFor: today });
      const bob = core.createItem({ title: "Bob", scheduledFor: today });
      const charlie = core.createItem({ title: "Charlie", scheduledFor: today });

      // Earlier change: mark "Pay the rent" urgent
      core.updateItem(rent.id, { priority: "urgent" });
      expect(core.getItem(rent.id)?.priority).toBe("urgent");

      const orderBefore = core.getTodaySummary(today).scheduledItems.map((i) => i.title);
      expect(orderBefore).toEqual(["Alice", "Bob", "Charlie"]);

      // Drag Charlie to first place on Today
      core.reorderTodayItems({
        dateKey: today,
        moves: [
          { id: charlie.id, position: "a0" },
          { id: alice.id, position: "a1" },
          { id: bob.id, position: "a2" },
        ],
      });
      expect(core.getTodaySummary(today).scheduledItems.map((i) => i.title)).toEqual([
        "Charlie",
        "Alice",
        "Bob",
      ]);

      // ⌘Z restores Today's previous order and leaves "Pay the rent" urgent!
      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(undone?.summary).toContain("Reordered 3 items on Today");
      expect(core.getTodaySummary(today).scheduledItems.map((i) => i.title)).toEqual(orderBefore);
      expect(core.getItem(rent.id)?.priority).toBe("urgent");

      // Redo puts Charlie back at the top
      const redone = core.redoLatestUserAction();
      expect(redone?.status).toBe("redone");
      expect(core.getTodaySummary(today).scheduledItems.map((i) => i.title)).toEqual([
        "Charlie",
        "Alice",
        "Bob",
      ]);

      // Undo again restores original order
      core.undoLatestUserAction();
      expect(core.getTodaySummary(today).scheduledItems.map((i) => i.title)).toEqual(orderBefore);
    });

    it("names unpinned items and views in History and undoes pin/unpin with ⌘Z without deleting the item", () => {
      const tax = core.createItem({ title: "File the tax papers" });

      // Pin then unpin the item
      core.togglePin({ entityType: "item", id: tax.id });
      expect(core.listPinnedEntries().map((p) => p.title)).toEqual(["File the tax papers"]);
      core.togglePin({ entityType: "item", id: tax.id });
      expect(core.listPinnedEntries()).toEqual([]);

      // History shows the item name, NOT a raw UUID
      const unpinEntry = core.listHistory({ limit: 1 })[0];
      expect(unpinEntry?.summary).toBe('Unpinned "File the tax papers"');
      expect(unpinEntry?.undoable).toBe(true);

      // ⌘Z brings the pin back and NEVER deletes "File the tax papers"!
      const undone = core.undoLatestUserAction();
      expect(undone?.status).toBe("undone");
      expect(undone?.summary).toBe('Unpinned "File the tax papers"');
      expect(core.getItem(tax.id)?.title).toBe("File the tax papers");
      expect(core.listPinnedEntries().map((p) => p.title)).toEqual(["File the tax papers"]);

      // Also verify built-in smart view pin/unpin + ⌘Z
      core.togglePin({ entityType: "smart_view", id: "builtin:high_priority" });
      core.togglePin({ entityType: "smart_view", id: "builtin:high_priority" });
      expect(core.listHistory({ limit: 1 })[0]?.summary).toBe('Unpinned "High priority"');

      const undoneView = core.undoLatestUserAction();
      expect(undoneView?.status).toBe("undone");
      expect(core.listPinnedEntries().map((p) => p.id)).toContain("builtin:high_priority");

      // Redo unpins the view again
      core.redoLatestUserAction();
      expect(core.listPinnedEntries().map((p) => p.id)).not.toContain("builtin:high_priority");
    });

    it("stops ⌘Z on routine toggle, rejected proposal, and standing order instead of undoing an older item, and advances only on explicit skipEventIds", () => {
      const older = core.createItem({ title: "Important task", priority: "none" });
      core.updateItem(older.id, { priority: "urgent" });

      // 1. Turn on Weekly review page routine
      const weekly = core.listRoutines().find((r) => r.kind === "weekly_review_page");
      expect(weekly).toBeDefined();
      if (!weekly) return;
      core.updateRoutine(weekly.id, { enabled: true });

      const stopRoutine = core.undoLatestUserAction();
      expect(stopRoutine?.status).toBe("not_undoable");
      if (stopRoutine?.status === "not_undoable") {
        expect(stopRoutine.action).toBe("routine.updated");
        expect(stopRoutine.summary).toBe("“Turned on Weekly review page” can’t be undone with ⌘Z");
        expect(stopRoutine.linkPath).toBe("/settings/general");
        expect(stopRoutine.linkLabel).toBe("Open Settings");
      }
      // Older urgent item was NOT touched!
      expect(core.getItem(older.id)?.priority).toBe("urgent");

      // 2. Reject a proposal
      const prop = core.createProposal({
        kind: "command",
        commandId: "items.create",
        title: "Tidy the yard list",
        payload: { title: "Sweep" },
        requestedBy: "claude-code",
      });
      core.rejectProposal(prop.id, "Not today");

      const stopReject = core.undoLatestUserAction();
      expect(stopReject?.status).toBe("not_undoable");
      if (stopReject?.status === "not_undoable") {
        expect(stopReject.action).toBe("proposal.rejected");
        expect(stopReject.summary).toBe("“Rejected Tidy the yard list” can’t be undone with ⌘Z");
        expect(stopReject.linkPath).toBe("/agents");
        expect(stopReject.linkLabel).toBe("Open Agents");
      }

      // 3. Create a standing order
      core.createStandingOrder({
        name: "Allow priority updates",
        commandId: "items.update",
        maxPerHour: 10,
        enabled: true,
      });

      const stopOrder = core.undoLatestUserAction();
      expect(stopOrder?.status).toBe("not_undoable");
      if (stopOrder?.status !== "not_undoable") return;
      expect(stopOrder.action).toBe("standing_order.created");
      expect(stopOrder.linkPath).toBe("/agents");
      expect(core.getItem(older.id)?.priority).toBe("urgent");

      // Explicit skipEventIds steps past all 3 non-undoable actions one by one until reaching older item!
      const skipIds = [stopOrder.eventId];
      const nextStop1 = core.undoLatestUserAction({ skipEventIds: skipIds });
      expect(nextStop1?.status).toBe("not_undoable");
      if (nextStop1?.status === "not_undoable") skipIds.push(nextStop1.eventId);

      const nextStop2 = core.undoLatestUserAction({ skipEventIds: skipIds });
      expect(nextStop2?.status).toBe("not_undoable");
      if (nextStop2?.status === "not_undoable") skipIds.push(nextStop2.eventId);

      const reachedOlder = core.undoLatestUserAction({ skipEventIds: skipIds });
      expect(reachedOlder?.status).toBe("undone");
      expect(core.getItem(older.id)?.priority).toBe("none");
    });

    it("classifies EVERY event action emitted in packages/core/src as either reversible or explicitly non-undoable", () => {
      const coreSrcDir = dirname(dirname(fileURLToPath(import.meta.url)));
      const sourceFiles = readdirSync(coreSrcDir).filter(
        (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
      );

      const emittedActions = new Set<string>();
      const recordCallPattern =
        /(?:recordEvent|recordRoutineAuditEvent)\(\s*\{[\s\S]*?action:\s*([^\n,]+)/g;
      const quotedLiteralPattern = /"([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)"/g;

      for (const file of sourceFiles) {
        const src = readFileSync(join(coreSrcDir, file), "utf8");
        for (const match of src.matchAll(recordCallPattern)) {
          const actionExpr = match[1] ?? "";
          for (const lit of actionExpr.matchAll(quotedLiteralPattern)) {
            if (lit[1]) emittedActions.add(lit[1]);
          }
        }
      }

      // Also catch `recordRoutineAuditEvent` action union values explicitly
      expect(emittedActions.size).toBeGreaterThan(40);

      const unclassified: string[] = [];
      for (const action of emittedActions) {
        const inReversible = REVERSIBLE_ACTIONS.has(action);
        const inNonUndoable = Object.prototype.hasOwnProperty.call(
          NON_UNDOABLE_USER_ACTIONS,
          action,
        );
        if (!inReversible && !inNonUndoable) {
          unclassified.push(action);
        }
      }
      expect(unclassified).toEqual([]);

      // Ensure REVERSIBLE_ACTIONS and NON_UNDOABLE_USER_ACTIONS never overlap
      for (const action of Object.keys(NON_UNDOABLE_USER_ACTIONS)) {
        expect(REVERSIBLE_ACTIONS.has(action)).toBe(false);
        const meta = NON_UNDOABLE_USER_ACTIONS[action];
        expect(meta?.label.trim().length).toBeGreaterThan(0);
        expect(meta?.linkPath.startsWith("/")).toBe(true);
        expect(meta?.linkLabel.trim().length).toBeGreaterThan(0);
      }

      // Verify specific Issue #201 actions are classified properly
      expect(REVERSIBLE_ACTIONS.has("today.reordered")).toBe(true);
      expect(REVERSIBLE_ACTIONS.has("pin.added")).toBe(true);
      expect(REVERSIBLE_ACTIONS.has("pin.removed")).toBe(true);
      expect(NON_UNDOABLE_USER_ACTIONS["routine.updated"]).toBeDefined();
      expect(NON_UNDOABLE_USER_ACTIONS["proposal.rejected"]).toBeDefined();
      expect(NON_UNDOABLE_USER_ACTIONS["standing_order.created"]).toBeDefined();
      expect(NON_UNDOABLE_USER_ACTIONS["standing_order.updated"]).toBeDefined();
      expect(NON_UNDOABLE_USER_ACTIONS["standing_order.deleted"]).toBeDefined();
    });
  });
});
