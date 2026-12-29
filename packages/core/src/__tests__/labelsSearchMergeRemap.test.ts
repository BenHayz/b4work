import { parseSearchQuery } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CommandRegistry } from "../commands.ts";
import { B4WorkError } from "../errors.ts";

describe("Labels: multi-label search, Space-move remapping, counts, promote & merge (#103)", () => {
  let core: B4WorkCore;

  beforeEach(() => {
    core = new B4WorkCore(":memory:");
  });

  afterEach(() => {
    core.close();
  });

  it("finds items across every matching label in the exact 3-label scenario (Home, Shop, and empty global)", () => {
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;

    const homePhone = core.createLabel({ spaceId: home.id, name: "phone", color: "#3b82f6" });
    const shopPhone = core.createLabel({ spaceId: shop.id, name: "Phone", color: "#10b981" });
    const globalPhone = core.createLabel({ spaceId: null, name: "phone", color: "#f59e0b" });

    const home1 = core.createItem({
      spaceId: home.id,
      title: "Call plumber",
      labelIds: [homePhone.id],
    });
    const home2 = core.createItem({
      spaceId: home.id,
      title: "Call electrician",
      labelIds: [homePhone.id],
    });
    const shop1 = core.createItem({
      spaceId: shop.id,
      title: "Call baker",
      labelIds: [shopPhone.id],
    });
    core.createItem({ spaceId: home.id, title: "Unrelated task" });

    const spaces = core.listSpaces();
    const labels = core.listLabels();

    // 1. `#phone` matches all three labels -> returns both Home items AND the Shop item (not empty!)
    const allParsed = parseSearchQuery("#phone", spaces, labels);
    expect(allParsed.labelIds?.sort()).toEqual([homePhone.id, shopPhone.id, globalPhone.id].sort());
    const allFound = core.search(allParsed.textQuery, {
      spaceId: allParsed.spaceId,
      labelIds: allParsed.labelIds,
    });
    expect(allFound.map((r) => r.id).sort()).toEqual([home1.id, home2.id, shop1.id].sort());

    // 2. `in:home #phone` matches Home's "phone" AND global "phone" (excluding Shop's item)
    const homeGlobalItem = core.createItem({
      spaceId: home.id,
      title: "Call roofer",
      labelIds: [globalPhone.id],
    });
    const inHomeParsed = parseSearchQuery("in:home #phone", spaces, labels);
    expect(inHomeParsed.spaceId).toBe(home.id);
    expect(inHomeParsed.labelIds?.sort()).toEqual([homePhone.id, globalPhone.id].sort());
    const inHomeFound = core.search(inHomeParsed.textQuery, {
      spaceId: inHomeParsed.spaceId,
      labelIds: inHomeParsed.labelIds,
    });
    expect(inHomeFound.map((r) => r.id).sort()).toEqual(
      [home1.id, home2.id, homeGlobalItem.id].sort(),
    );

    // 3. Backwards compatibility: single `labelId` still filters to just that one label
    const singleFound = core.search("", { labelId: shopPhone.id });
    expect(singleFound.map((r) => r.id)).toEqual([shop1.id]);
  });

  it("remaps matching-name labels when moving items and subtasks between Spaces, excludes remapped labels from droppedLabels, and restores originals on Undo", () => {
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const work = core.createSpace({ name: "Work", template: "project" }).space;

    const shopPhone = core.createLabel({ spaceId: shop.id, name: "phone", color: "#3b82f6" });
    const shopOven = core.createLabel({ spaceId: shop.id, name: "oven", color: "#ef4444" });
    const homePhone = core.createLabel({ spaceId: home.id, name: "Phone", color: "#10b981" });
    const globalUrgent = core.createLabel({ spaceId: null, name: "urgent", color: "#f59e0b" });
    const globalErrand = core.createLabel({ spaceId: null, name: "errand", color: "#8b5cf6" });
    const shopErrand = core.createLabel({ spaceId: shop.id, name: "Errand", color: "#06b6d4" });

    const parent = core.createItem({
      spaceId: shop.id,
      title: "Call the baker",
      labelIds: [shopPhone.id, shopOven.id, globalUrgent.id],
    });
    const subtask = core.createItem({
      spaceId: shop.id,
      parentId: parent.id,
      title: "Confirm delivery time",
      labelIds: [shopPhone.id, shopErrand.id],
    });

    // Move Shop -> Home: shopPhone -> homePhone, shopErrand -> globalErrand, globalUrgent kept, ONLY shopOven dropped!
    const effects = {
      affectedSubtasks: 0,
      movedPagesCount: 0,
      droppedLabels: [] as string[],
      droppedCycleName: null as string | null,
      droppedCycles: [] as string[],
      archivedBecauseNoCanceledStatus: false,
      openSubtaskIds: [] as string[],
    };
    const moved = core.updateItem(parent.id, { spaceId: home.id }, { itemEffects: effects });
    expect(moved.spaceId).toBe(home.id);
    expect(moved.labelIds.sort()).toEqual([homePhone.id, globalUrgent.id].sort());
    expect(effects.droppedLabels).toEqual(["oven"]);

    const movedSub = core.getItem(subtask.id);
    expect(movedSub?.spaceId).toBe(home.id);
    expect(movedSub?.labelIds.sort()).toEqual([homePhone.id, globalErrand.id].sort());

    // Undo restores exact original Space-local label IDs on both parent and subtask!
    const undone = core.undoLatestUserAction();
    expect(undone?.status).toBe("undone");
    expect(core.getItem(parent.id)?.spaceId).toBe(shop.id);
    expect(core.getItem(parent.id)?.labelIds.sort()).toEqual(
      [shopPhone.id, shopOven.id, globalUrgent.id].sort(),
    );
    expect(core.getItem(subtask.id)?.spaceId).toBe(shop.id);
    expect(core.getItem(subtask.id)?.labelIds.sort()).toEqual([shopPhone.id, shopErrand.id].sort());

    // Moving Shop -> Work where only global "errand" matches remaps shopErrand -> globalErrand and drops nothing for it
    const errandItem = core.createItem({
      spaceId: shop.id,
      title: "Pick up flour",
      labelIds: [shopErrand.id],
    });
    const workEffects = {
      affectedSubtasks: 0,
      movedPagesCount: 0,
      droppedLabels: [] as string[],
      droppedCycleName: null as string | null,
      droppedCycles: [] as string[],
      archivedBecauseNoCanceledStatus: false,
      openSubtaskIds: [] as string[],
    };
    const movedWork = core.updateItem(
      errandItem.id,
      { spaceId: work.id },
      { itemEffects: workEffects },
    );
    expect(movedWork.labelIds).toEqual([globalErrand.id]);
    expect(workEffects.droppedLabels).toEqual([]);

    // Bulk move also remaps matching labels and omits remapped labels from droppedLabels
    const bulkItem = core.createItem({
      spaceId: shop.id,
      title: "Call supplier",
      labelIds: [shopPhone.id],
    });
    const bulkRes = core.bulkUpdateItems({
      ids: [bulkItem.id],
      patch: { spaceId: home.id },
    });
    expect(core.getItem(bulkItem.id)?.labelIds).toEqual([homePhone.id]);
    expect(bulkRes.droppedLabels).toBeUndefined();
  });

  it("does not report remapped labels as dropped on approval cards or block auto-approval", () => {
    core.setModuleConfig("agents", { globalMode: "enabled" });
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;
    const home = core.createSpace({ name: "Home", template: "project" }).space;

    const shopPhone = core.createLabel({ spaceId: shop.id, name: "phone", color: "#3b82f6" });
    const shopOven = core.createLabel({ spaceId: shop.id, name: "oven", color: "#ef4444" });
    core.createLabel({ spaceId: home.id, name: "Phone", color: "#10b981" });

    const remapOnly = core.createItem({
      spaceId: shop.id,
      title: "Call baker",
      labelIds: [shopPhone.id],
    });
    const withDrop = core.createItem({
      spaceId: shop.id,
      title: "Fix oven",
      labelIds: [shopPhone.id, shopOven.id],
    });

    const commands = new CommandRegistry(core);
    const safeProposal = core.createProposal(
      {
        kind: "command",
        commandId: "items.update",
        title: "Move Call baker to Home",
        payload: { id: remapOnly.id, spaceId: home.id },
        spaceId: home.id,
        requestedBy: "bot",
      },
      { actor: { type: "agent", id: "bot" } },
    );
    const dropProposal = core.createProposal(
      {
        kind: "command",
        commandId: "items.update",
        title: "Move Fix oven to Home",
        payload: { id: withDrop.id, spaceId: home.id },
        spaceId: home.id,
        requestedBy: "bot",
      },
      { actor: { type: "agent", id: "bot" } },
    );

    const diffs = core.computeProposalDiffs([safeProposal, dropProposal]);
    expect(diffs[safeProposal.id]?.notes ?? []).toEqual([]);
    expect(diffs[dropProposal.id]?.notes).toEqual(["The label “oven” stays in Shop"]);

    // approveSafeProposals approves the remap-only move and skips the move that drops "oven"
    const approved = core.approveSafeProposals(
      { proposalIds: [safeProposal.id, dropProposal.id] },
      (proposal, execOptions) =>
        commands.execute(proposal.commandId, proposal.payload, execOptions),
    );
    expect(approved.executed.map((p) => p.id)).toEqual([safeProposal.id]);
    expect(approved.skipped.map((s) => s.id)).toEqual([dropProposal.id]);
    expect(core.getItem(remapOnly.id)?.spaceId).toBe(home.id);
    expect(core.getItem(withDrop.id)?.spaceId).toBe(shop.id);
  });

  it("promotes a Space label to all Spaces, merges matching Spaces/items/views/templates atomically, and reverses completely on Undo & Redo", () => {
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;

    const homePhone = core.createLabel({ spaceId: home.id, name: "phone", color: "#3b82f6" });
    const shopPhone = core.createLabel({ spaceId: shop.id, name: "Phone", color: "#10b981" });
    const shopOther = core.createLabel({ spaceId: shop.id, name: "urgent", color: "#ef4444" });

    const homeItem = core.createItem({
      spaceId: home.id,
      title: "Call plumber",
      labelIds: [homePhone.id],
    });
    const shopItem = core.createItem({
      spaceId: shop.id,
      title: "Call baker",
      labelIds: [shopPhone.id, shopOther.id],
    });
    const archivedShopItem = core.createItem({
      spaceId: shop.id,
      title: "Old supplier call",
      labelIds: [shopPhone.id],
    });
    core.updateItem(archivedShopItem.id, { archivedAt: "2026-12-20T10:00:00.000Z" });

    // Saved view & item template in Shop referencing shopPhone
    core.updateSpace(shop.id, {
      settings: {
        savedViews: [
          {
            id: "shop-calls",
            name: "Shop calls",
            filterText: "",
            statusIds: [],
            priorities: [],
            waitingOn: [],
            labelIds: [shopPhone.id],
            dueWindow: "any",
            blockedState: "all",
            showCompleted: false,
            sortKey: "status",
            sortAsc: true,
          },
        ],
      },
    });
    const shopTemplate = core.createSpaceItemTemplate({
      spaceId: shop.id,
      name: "Call checklist",
      title: "Call vendor",
      labelIds: [shopPhone.id],
    });
    const smartView = core.createSmartView({
      name: "Shop phone view",
      filter: {
        spaceId: shop.id,
        labelId: shopPhone.id,
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: false,
      },
    });

    // Promote homePhone to global and merge shopPhone in one atomic batch
    const promoted = core.promoteLabel(homePhone.id, {
      name: "phone",
      color: "#6366f1",
      mergeMatching: true,
    });
    expect(promoted.label.id).toBe(homePhone.id);
    expect(promoted.label.spaceId).toBeNull();
    expect(promoted.label.color).toBe("#6366f1");
    expect(promoted.mergedIds).toEqual([shopPhone.id]);
    expect(promoted.updatedItemCount).toBe(2); // shopItem + archivedShopItem
    expect(promoted.updatedSavedViewCount).toBe(1);
    expect(promoted.updatedSmartViewCount).toBe(1);

    // shopPhone is deleted; homePhone is global; all items/views/templates point to homePhone
    expect(core.getLabel(shopPhone.id)).toBeNull();
    expect(core.getItem(homeItem.id)?.labelIds).toEqual([homePhone.id]);
    expect(core.getItem(shopItem.id)?.labelIds).toEqual([homePhone.id, shopOther.id]);
    expect(core.getItem(archivedShopItem.id)?.labelIds).toEqual([homePhone.id]);
    expect(core.getSpace(shop.id)?.settings.savedViews).toMatchObject([
      { id: "shop-calls", labelIds: [homePhone.id] },
    ]);
    expect(core.listSpaceItemTemplates(shop.id)).toMatchObject([
      { id: shopTemplate.template.id, labelIds: [homePhone.id] },
    ]);
    expect(core.getSmartView(smartView.id)?.filter.labelIds).toEqual([homePhone.id]);

    // One Cmd+Z cleanly reverses EVERYTHING: labels, items, saved views, templates, and smart views!
    const undoRes = core.undoLatestUserAction();
    expect(undoRes?.status).toBe("undone");
    expect(core.getLabel(homePhone.id)?.spaceId).toBe(home.id);
    expect(core.getLabel(homePhone.id)?.color).toBe("#3b82f6");
    expect(core.getLabel(shopPhone.id)?.spaceId).toBe(shop.id);
    expect(core.getItem(shopItem.id)?.labelIds).toEqual([shopPhone.id, shopOther.id]);
    expect(core.getItem(archivedShopItem.id)?.labelIds).toEqual([shopPhone.id]);
    expect(core.getSpace(shop.id)?.settings.savedViews).toMatchObject([
      { id: "shop-calls", labelIds: [shopPhone.id] },
    ]);
    expect(core.listSpaceItemTemplates(shop.id)).toMatchObject([
      { id: shopTemplate.template.id, labelIds: [shopPhone.id] },
    ]);
    expect(core.getSmartView(smartView.id)?.filter.labelIds).toEqual([shopPhone.id]);

    // One Shift+Cmd+Z cleanly reapplies EVERYTHING!
    const redoRes = core.redoLatestUserAction();
    expect(redoRes?.status).toBe("redone");
    expect(core.getLabel(homePhone.id)?.spaceId).toBeNull();
    expect(core.getLabel(shopPhone.id)).toBeNull();
    expect(core.getItem(shopItem.id)?.labelIds).toEqual([homePhone.id, shopOther.id]);
    expect(core.getSpace(shop.id)?.settings.savedViews).toMatchObject([
      { id: "shop-calls", labelIds: [homePhone.id] },
    ]);
    expect(core.getSmartView(smartView.id)?.filter.labelIds).toEqual([homePhone.id]);
  });

  it("merges a Space label into an existing global label when promoting with mergeMatching, and merges same-scope labels with deduplication + Undo/Redo", () => {
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;

    // 1. Existing global "phone" + Home "phone" + Shop "phone" -> promoting Home's merges both into global
    const globalPhone = core.createLabel({ spaceId: null, name: "phone", color: "#f59e0b" });
    const homePhone = core.createLabel({ spaceId: home.id, name: "phone", color: "#3b82f6" });
    const shopPhone = core.createLabel({ spaceId: shop.id, name: "phone", color: "#10b981" });
    const homeItem = core.createItem({
      spaceId: home.id,
      title: "Call dentist",
      labelIds: [homePhone.id, globalPhone.id],
    });
    const shopItem = core.createItem({
      spaceId: shop.id,
      title: "Call roaster",
      labelIds: [shopPhone.id],
    });

    const combined = core.promoteLabel(homePhone.id, { mergeMatching: true });
    expect(combined.label.id).toBe(globalPhone.id);
    expect(combined.mergedIds.sort()).toEqual([homePhone.id, shopPhone.id].sort());
    expect(core.getItem(homeItem.id)?.labelIds).toEqual([globalPhone.id]); // deduplicated!
    expect(core.getItem(shopItem.id)?.labelIds).toEqual([globalPhone.id]);
    expect(core.getLabel(homePhone.id)).toBeNull();
    expect(core.getLabel(shopPhone.id)).toBeNull();

    // Undo restores both Space labels and original deduplicated/non-deduplicated item labelIds
    core.undoLatestUserAction();
    expect(core.getLabel(homePhone.id)?.spaceId).toBe(home.id);
    expect(core.getLabel(shopPhone.id)?.spaceId).toBe(shop.id);
    expect(core.getItem(homeItem.id)?.labelIds.sort()).toEqual(
      [homePhone.id, globalPhone.id].sort(),
    );
    expect(core.getItem(shopItem.id)?.labelIds).toEqual([shopPhone.id]);

    // 2. Same-scope merge: merge "calls" into "phone" inside Home (deduplicating items + views)
    const homeCalls = core.createLabel({ spaceId: home.id, name: "calls", color: "#ec4899" });
    const onlyCalls = core.createItem({
      spaceId: home.id,
      title: "Call insurance",
      labelIds: [homeCalls.id],
    });
    const bothLabels = core.createItem({
      spaceId: home.id,
      title: "Call vet",
      labelIds: [homeCalls.id, homePhone.id],
    });
    const sv = core.createSmartView({
      name: "Home calls",
      filter: {
        spaceId: home.id,
        labelId: homeCalls.id,
        blockedState: "all",
        dueWindow: "any",
        includeCompleted: false,
      },
    });

    const merged = core.mergeLabels({ sourceIds: [homeCalls.id], targetId: homePhone.id });
    expect(merged.label.id).toBe(homePhone.id);
    expect(merged.updatedItemCount).toBe(2);
    expect(merged.updatedSmartViewCount).toBe(1);
    expect(core.getLabel(homeCalls.id)).toBeNull();
    expect(core.getItem(onlyCalls.id)?.labelIds).toEqual([homePhone.id]);
    expect(core.getItem(bothLabels.id)?.labelIds).toEqual([homePhone.id]);
    expect(core.getSmartView(sv.id)?.filter.labelIds).toEqual([homePhone.id]);

    // Single-event Undo from History (undoChange) reverses the entire merge batch too!
    const deleteEv = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "label.deleted" && e.entityId === homeCalls.id);
    if (!deleteEv) throw new Error("Expected label.deleted event");
    core.undoChange(deleteEv.id);
    expect(core.getLabel(homeCalls.id)?.name).toBe("calls");
    expect(core.getItem(onlyCalls.id)?.labelIds).toEqual([homeCalls.id]);
    expect(core.getItem(bothLabels.id)?.labelIds.sort()).toEqual(
      [homeCalls.id, homePhone.id].sort(),
    );
    expect(core.getSmartView(sv.id)?.filter.labelIds).toEqual([homeCalls.id]);
  });

  it("refuses undoing a Space-to-all-Spaces promotion if an item in another Space later uses that label", () => {
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const shop = core.createSpace({ name: "Shop", template: "project" }).space;
    const phone = core.createLabel({ spaceId: home.id, name: "phone" });

    const promoted = core.promoteLabel(phone.id, { mergeMatching: false });
    expect(promoted.label.spaceId).toBeNull();

    // Another Space starts using the now-global label
    core.createItem({ spaceId: shop.id, title: "Call supplier", labelIds: [phone.id] });

    expect(() => core.undoBatch(promoted.batchId)).toThrow(B4WorkError);
    expect(core.getLabel(phone.id)?.spaceId).toBeNull();
  });

  it("blocks agents from merging or promoting labels", () => {
    const home = core.createSpace({ name: "Home", template: "project" }).space;
    const phone = core.createLabel({ spaceId: home.id, name: "phone" });
    const calls = core.createLabel({ spaceId: home.id, name: "calls" });

    expect(() =>
      core.mergeLabels(
        { sourceIds: [phone.id], targetId: calls.id },
        { actor: { type: "agent", id: "bot" } },
      ),
    ).toThrow(B4WorkError);

    expect(() =>
      core.promoteLabel(phone.id, { mergeMatching: true }, { actor: { type: "agent", id: "bot" } }),
    ).toThrow(B4WorkError);
  });

  it("computes accurate label usage counts (total vs open) and returns affectedItemCount on deleteLabel", () => {
    const { space, statuses } = core.createSpace({ name: "Home", template: "project" });
    const doneStatus = statuses.find((s) => s.group === "done");
    if (!doneStatus) throw new Error("Expected done status");
    const phone = core.createLabel({ spaceId: space.id, name: "phone" });
    const unused = core.createLabel({ spaceId: space.id, name: "unused" });

    const open1 = core.createItem({ spaceId: space.id, title: "Open 1", labelIds: [phone.id] });
    const done1 = core.createItem({
      spaceId: space.id,
      title: "Done 1",
      statusId: doneStatus.id,
      labelIds: [phone.id],
    });
    const archived1 = core.createItem({
      spaceId: space.id,
      title: "Archived 1",
      labelIds: [phone.id],
    });
    core.updateItem(archived1.id, { archivedAt: "2026-12-20T10:00:00.000Z" });
    const trashed1 = core.createItem({
      spaceId: space.id,
      title: "Trashed 1",
      labelIds: [phone.id],
    });
    core.deleteItem(trashed1.id);

    const labelsWithCounts = core.listLabels({ includeCounts: true });
    expect(labelsWithCounts.find((l) => l.id === phone.id)).toMatchObject({
      totalCount: 3, // open1 + done1 + archived1 (excludes trashed1)
      openCount: 1, // open1 only
    });
    expect(labelsWithCounts.find((l) => l.id === unused.id)).toMatchObject({
      totalCount: 0,
      openCount: 0,
    });

    // deleteLabel returns exact affectedItemCount
    expect(core.deleteLabel(unused.id).affectedItemCount).toBe(0);
    const delPhone = core.deleteLabel(phone.id);
    expect(delPhone.affectedItemCount).toBe(3);
    expect(core.getItem(open1.id)?.labelIds).toEqual([]);
    expect(core.getItem(done1.id)?.labelIds).toEqual([]);
    expect(core.getItem(archived1.id)?.labelIds).toEqual([]);
  });
});
