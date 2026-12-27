import { type FieldChange, FieldKeySchema, readRequestFields } from "@b4work/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";
import { B4WorkCore } from "../index.ts";

describe("Issue #187: unique custom field keys, name+kind moves/imports, and clear Undo", () => {
  let core: B4WorkCore;
  let tick: number;

  beforeEach(() => {
    tick = 0;
    core = new B4WorkCore(":memory:", {
      clock: () => new Date(Date.UTC(2026, 11, 22, 10, 0, tick++)),
    });
  });

  afterEach(() => core.close());

  function describeChanges(changes: readonly FieldChange[]): string[] {
    return changes.map(
      ({ label, before, after }) => `${label}: ${before ?? "none"} → ${after ?? "none"}`,
    );
  }

  it("assigns random valid keys to non-Latin fields so deleting Цена and adding Адрес never collides and History keeps Цена", () => {
    const { space } = core.createSpace({ name: "Магазин", template: "project" });
    const price = core.createFieldDefinition({
      spaceId: space.id,
      label: "Цена",
      type: "number",
    });
    expect(FieldKeySchema.safeParse(price.key).success).toBe(true);
    expect(price.key).not.toBe("field");

    const item = core.createItem({ spaceId: space.id, title: "Стол" });
    core.updateItem(item.id, { fields: { [price.key]: 1200 } });

    core.deleteFieldDefinition(price.id);
    const address = core.createFieldDefinition({
      spaceId: space.id,
      label: "Адрес",
      type: "text",
    });

    expect(FieldKeySchema.safeParse(address.key).success).toBe(true);
    expect(address.key).not.toBe("field");
    expect(address.key).not.toBe(price.key);

    // Item must NOT show 1200 under Адрес!
    const refreshed = core.getItem(item.id);
    expect(refreshed?.fields[address.key]).toBeUndefined();
    expect(refreshed?.fields[price.key]).toBe(1200);

    // History of the edit still labels the value as Цена (NOT Адрес or the raw key!)
    const timeline = core.getItemTimeline(item.id);
    const editEntry = timeline.entries.find(
      (e) => e.entryType === "event" && e.action === "item.updated",
    );
    expect(
      editEntry && editEntry.entryType === "event" ? describeChanges(editEntry.changes) : [],
    ).toEqual(["Цена: none → 1200"]);

    const historyEntry = core
      .listHistory({ limit: 20 })
      .find((e) => e.entityId === item.id && e.action === "item.updated");
    expect(describeChanges(historyEntry?.changes ?? [])).toEqual(["Цена: none → 1200"]);
  });

  it("never reuses keys held by soft-deleted fields or archived/Trashed items, except same name + same kind", () => {
    const { space } = core.createSpace({ name: "Shop", template: "project" });

    // 1. Delete Cost (Number, 50), re-add Cost (Text) -> fresh key, old Number value stays hidden
    const costNum = core.createFieldDefinition({
      spaceId: space.id,
      label: "Cost",
      type: "number",
    });
    expect(costNum.key).toBe("cost");
    const lamp = core.createItem({
      spaceId: space.id,
      title: "Lamp",
      fields: { [costNum.key]: 50 },
    });
    core.deleteFieldDefinition(costNum.id);

    expect(core.listDeletedFieldDefinitionsWithCounts(space.id)).toEqual([
      { id: costNum.id, key: "cost", label: "Cost", type: "number", itemCount: 1 },
    ]);

    const costText = core.createFieldDefinition({
      spaceId: space.id,
      label: "Cost",
      type: "text",
    });
    expect(costText.key).toBe("cost_2");
    expect(core.getItem(lamp.id)?.fields[costText.key]).toBeUndefined();

    // Delete Cost (Text) and re-add Cost (Number) -> reuses original `cost` key and brings 50 back!
    core.deleteFieldDefinition(costText.id);
    const costNumAgain = core.createFieldDefinition({
      spaceId: space.id,
      label: "cost",
      type: "number",
    });
    expect(costNumAgain.key).toBe("cost");
    expect(core.getItem(lamp.id)?.fields[costNumAgain.key]).toBe(50);

    // 2. Keys present only on archived or soft-deleted (Trash) items are never reused either!
    const archived = core.createItem({
      spaceId: space.id,
      title: "Archived item",
      fields: { notes_old: "secret" },
    });
    core.updateItem(archived.id, { archivedAt: core.nowIso() });

    const trashed = core.createItem({
      spaceId: space.id,
      title: "Trashed item",
      fields: { rating_old: 5 },
    });
    core.deleteItem(trashed.id);

    const notesField = core.createFieldDefinition({
      spaceId: space.id,
      label: "Notes old",
      type: "text",
    });
    const ratingField = core.createFieldDefinition({
      spaceId: space.id,
      label: "Rating old",
      type: "rating",
    });
    expect(notesField.key).toBe("notes_old_2");
    expect(ratingField.key).toBe("rating_old_2");
  });

  it("remaps custom field values by name+kind on Space moves, stashes unmatched values, restores them on return, and preserves historical Space labels", () => {
    const { space: spA } = core.createSpace({ name: "Склад", template: "project" });
    const { space: spB } = core.createSpace({ name: "Квартира", template: "project" });
    const { space: spC } = core.createSpace({ name: "Магазин", template: "project" });

    // Non-Latin Spaces even if both had legacy colliding key "field"!
    const priceA = core.createFieldDefinition({
      spaceId: spA.id,
      key: "field",
      label: "Цена",
      type: "number",
    });
    const roomB = core.createFieldDefinition({
      spaceId: spB.id,
      key: "field",
      label: "Комната",
      type: "text",
    });
    const priceC = core.createFieldDefinition({
      spaceId: spC.id,
      label: "Цена",
      type: "number",
    });

    const sofa = core.createItem({ spaceId: spA.id, title: "Диван" });
    core.updateItem(sofa.id, { fields: { [priceA.key]: 1200 } });

    // Move Space A -> Space B: Цена does NOT bleed into Комната!
    core.updateItem(sofa.id, { spaceId: spB.id });
    const inB = core.getItem(sofa.id);
    expect(inB?.fields[roomB.key]).toBeUndefined();

    // Earlier History entry STILL says Цена: none → 1200 (not Комната!)
    const historyInB = core
      .getItemTimeline(sofa.id)
      .entries.filter((e) => e.entryType === "event")
      .map((e) => describeChanges(e.changes));
    expect(historyInB).toContainEqual(["Цена: none → 1200"]);
    // Move event itself must not leak internal stash keys into History!
    for (const entryChanges of historyInB) {
      for (const line of entryChanges) {
        expect(line).not.toContain("~");
      }
    }

    // Move Space B -> Space C (which HAS Цена as Number): stashed Цена promotes cleanly!
    core.updateItem(sofa.id, { spaceId: spC.id });
    expect(core.getItem(sofa.id)?.fields[priceC.key]).toBe(1200);

    // Move back Space C -> Space B -> Space A: Цена returns cleanly to Space A!
    core.updateItem(sofa.id, { spaceId: spB.id });
    expect(core.getItem(sofa.id)?.fields[roomB.key]).toBeUndefined();
    core.updateItem(sofa.id, { spaceId: spA.id });
    expect(core.getItem(sofa.id)?.fields[priceA.key]).toBe(1200);

    // English renamed fields: Width renamed to Depth (key stays "width") moved to Space with both Width and Depth
    const { space: workshop } = core.createSpace({ name: "Workshop", template: "project" });
    const { space: studio } = core.createSpace({ name: "Studio", template: "project" });

    const renamed = core.createFieldDefinition({
      spaceId: workshop.id,
      label: "Width",
      type: "number",
    });
    core.updateFieldDefinition(renamed.id, { label: "Depth" });
    expect(renamed.key).toBe("width");

    const studioWidth = core.createFieldDefinition({
      spaceId: studio.id,
      label: "Width",
      type: "number",
    });
    const studioDepth = core.createFieldDefinition({
      spaceId: studio.id,
      label: "Depth",
      type: "number",
    });
    // Same name, different kind: Cost (Number) vs Cost (Text)
    const workshopCost = core.createFieldDefinition({
      spaceId: workshop.id,
      label: "Cost",
      type: "number",
    });
    const studioCost = core.createFieldDefinition({
      spaceId: studio.id,
      label: "Cost",
      type: "text",
    });

    const shelf = core.createItem({
      spaceId: workshop.id,
      title: "Build shelf",
      fields: { [renamed.key]: 80, [workshopCost.key]: 45 },
    });
    core.updateItem(shelf.id, { spaceId: studio.id });
    const movedShelf = core.getItem(shelf.id);
    expect(movedShelf?.fields[studioDepth.key]).toBe(80);
    expect(movedShelf?.fields[studioWidth.key]).toBeUndefined();
    expect(movedShelf?.fields[studioCost.key]).toBeUndefined();

    // Move back to Workshop: Depth remaps back to `width`, stashed Cost (Number) returns to `cost`!
    core.updateItem(shelf.id, { spaceId: workshop.id });
    const backShelf = core.getItem(shelf.id);
    expect(backShelf?.fields[renamed.key]).toBe(80);
    expect(backShelf?.fields[workshopCost.key]).toBe(45);
  });

  it("imports custom fields by name+kind, warns on type mismatches, creates missing fields into another Space, and maps settings.requests after fields", () => {
    // 1. Source workspace exports Shop with Cost (Text: "cheap, ca. 5")
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    const otherDst = new B4WorkCore(":memory:");
    try {
      const srcShop = src.createSpace({ name: "Shop", template: "project" });
      const srcCost = src.createFieldDefinition({
        spaceId: srcShop.space.id,
        label: "Cost",
        type: "text",
      });
      const srcVendor = src.createFieldDefinition({
        spaceId: srcShop.space.id,
        label: "Vendor",
        type: "text",
      });
      src.createItem({
        spaceId: srcShop.space.id,
        title: "Mug",
        fields: { [srcCost.key]: "cheap, ca. 5", [srcVendor.key]: "Pottery Co" },
      });
      src.createItem({
        spaceId: srcShop.space.id,
        title: "Plate",
        fields: { [srcCost.key]: "about 8" },
      });
      src.createItem({
        spaceId: srcShop.space.id,
        title: "Bowl",
        fields: { [srcCost.key]: "under 10" },
      });
      const exported = JSON.stringify(buildWorkspaceJsonExport(src));

      // Case A: Destination Shop renamed Cost -> Price (Number, keeping key `cost`)
      // Importing must NOT shove text into Price; it creates Cost (Text) with a new key!
      const dstShop = dst.createSpace({ name: "Shop", template: "project" });
      const dstPrice = dst.createFieldDefinition({
        spaceId: dstShop.space.id,
        label: "Cost",
        type: "number",
      });
      dst.updateFieldDefinition(dstPrice.id, { label: "Price" });
      expect(dstPrice.key).toBe("cost");

      const prevRenamed = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: exported,
      });
      expect(prevRenamed.counts.fieldDefinitions).toBe(2);
      expect(prevRenamed.fieldNames).toEqual(["Cost", "Vendor"]);
      expect(prevRenamed.warnings).toEqual([]);

      const commitRenamed = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: exported,
      });
      expect(commitRenamed.created.fieldDefinitions).toBe(2);
      const dstDefs = dst.listFieldDefinitions(dstShop.space.id);
      const importedCost = dstDefs.find((d) => d.label === "Cost");
      const importedVendor = dstDefs.find((d) => d.label === "Vendor");
      expect(importedCost?.type).toBe("text");
      expect(importedCost?.key).not.toBe("cost");
      const mug = dst.listItems({ spaceId: dstShop.space.id }).find((i) => i.title === "Mug");
      expect(mug?.fields[dstPrice.key]).toBeUndefined();
      expect(mug?.fields[importedCost?.key ?? ""]).toBe("cheap, ca. 5");
      expect(mug?.fields[importedVendor?.key ?? ""]).toBe("Pottery Co");

      // Case B: Destination Garden ALREADY has Cost (Number) and receives import via targetSpaceId (`Add to: Garden`)
      const garden = otherDst.createSpace({ name: "Garden", template: "project" });
      const gardenCostNum = otherDst.createFieldDefinition({
        spaceId: garden.space.id,
        label: "Cost",
        type: "number",
      });

      const prevGarden = previewWorkspaceImport(otherDst, {
        format: "b4work_json",
        content: exported,
        targetSpaceId: garden.space.id,
      });
      expect(prevGarden.counts.fieldDefinitions).toBe(1);
      expect(prevGarden.fieldNames).toEqual(["Vendor"]);
      expect(prevGarden.warnings).toContain(
        "3 values of “Cost”: the Space has a field with this name of another kind",
      );

      const commitGarden = commitWorkspaceImport(otherDst, {
        format: "b4work_json",
        content: exported,
        targetSpaceId: garden.space.id,
      });
      expect(commitGarden.created.fieldDefinitions).toBe(1);
      expect(commitGarden.warnings).toContain(
        "3 values of “Cost”: the Space has a field with this name of another kind",
      );
      const gardenVendor = otherDst
        .listFieldDefinitions(garden.space.id)
        .find((d) => d.label === "Vendor");
      expect(gardenVendor).toBeTruthy();
      const gardenMug = otherDst
        .listItems({ spaceId: garden.space.id })
        .find((i) => i.title === "Mug");
      // Incompatible text was NOT shoved into Garden's Number Cost field!
      expect(gardenMug?.fields[gardenCostNum.key]).toBeUndefined();
      // Missing Vendor field was created and its value preserved!
      expect(gardenMug?.fields[gardenVendor?.key ?? ""]).toBe("Pottery Co");
    } finally {
      src.close();
      dst.close();
      otherDst.close();
    }

    // Case C: settings.requests remaps keys AFTER custom fields are resolved/created
    const reqSrc = new B4WorkCore(":memory:");
    const reqDst = new B4WorkCore(":memory:");
    try {
      const s = reqSrc.createSpace({ name: "Orders", template: "project" });
      const arrived = reqSrc.createFieldDefinition({
        spaceId: s.space.id,
        label: "Arrived",
        type: "date",
      });
      const lead = reqSrc.createFieldDefinition({
        spaceId: s.space.id,
        label: "Lead",
        type: "number",
      });
      reqSrc.updateSpace(s.space.id, {
        settings: { requests: { arrived: arrived.key, leadDays: lead.key } },
      });
      reqSrc.createItem({
        spaceId: s.space.id,
        title: "Monthly report",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
        fields: { [lead.key]: 5 },
      });
      const exported = JSON.stringify(buildWorkspaceJsonExport(reqSrc));

      // Destination Orders already occupies the raw key `arrived` with a renamed field!
      const d = reqDst.createSpace({ name: "Orders", template: "project" });
      const occupied = reqDst.createFieldDefinition({
        spaceId: d.space.id,
        label: "Arrived",
        type: "date",
      });
      reqDst.updateFieldDefinition(occupied.id, { label: "Legacy Date" });

      commitWorkspaceImport(reqDst, { format: "b4work_json", content: exported });
      const dstOrders = reqDst.getSpace(d.space.id);
      const dstDefs = reqDst.listFieldDefinitions(d.space.id);
      const newArrived = dstDefs.find((f) => f.label === "Arrived");
      const newLead = dstDefs.find((f) => f.label === "Lead");
      expect(newArrived?.key).toBe("arrived_2");
      expect(newLead?.key).toBe("lead");
      expect(readRequestFields(dstOrders?.settings ?? {}, dstDefs)).toEqual({
        arrived: "arrived_2",
        leadDays: "lead",
      });
    } finally {
      reqSrc.close();
      reqDst.close();
    }
  });

  it("restores deleted fields whenever no active field shares the name, and gives plain-language Undo messages for field and label conflicts", () => {
    const { space } = core.createSpace({ name: "Garden", template: "project" });

    // 1. Delete Цена, add Адрес, undo deletion of Цена -> restores cleanly with its value!
    const price = core.createFieldDefinition({
      spaceId: space.id,
      label: "Цена",
      type: "number",
    });
    const item = core.createItem({
      spaceId: space.id,
      title: "Полка",
      fields: { [price.key]: 900 },
    });
    core.deleteFieldDefinition(price.id);
    const deletePriceEvent = core.listEvents({ limit: 1 })[0];
    core.createFieldDefinition({ spaceId: space.id, label: "Адрес", type: "text" });
    core.undoEvent(deletePriceEvent?.id ?? "");
    expect(core.listFieldDefinitions(space.id).map((f) => f.label)).toContain("Цена");
    expect(core.getItem(item.id)?.fields[price.key]).toBe(900);

    // 2. Delete Cost, add active Cost, undo deletion -> plain-language message!
    const cost1 = core.createFieldDefinition({ spaceId: space.id, label: "Cost", type: "number" });
    core.deleteFieldDefinition(cost1.id);
    const deleteCostEvent = core.listEvents({ limit: 1 })[0];
    const cost2 = core.createFieldDefinition({ spaceId: space.id, label: "Cost", type: "number" });
    expect(() => core.undoEvent(deleteCostEvent?.id ?? "")).toThrow(
      "There is already a field “Cost”. Rename it, and try again.",
    );

    // 3. Rename Cost -> Fee (keeps key `cost`), then undo deleting original Cost -> succeeds with a fresh key!
    core.updateFieldDefinition(cost2.id, { label: "Fee" });
    core.undoEvent(deleteCostEvent?.id ?? "");
    const activeAfter = core.listFieldDefinitions(space.id);
    expect(activeAfter.find((f) => f.id === cost2.id)?.key).toBe("cost");
    const restoredCost = activeAfter.find((f) => f.id === cost1.id);
    expect(restoredCost?.label).toBe("Cost");
    expect(restoredCost?.key).toBe("cost_2");

    // 4. Delete label "urgent", add "Urgent", undo deletion -> plain-language message!
    const urgent1 = core.createLabel({ spaceId: space.id, name: "urgent", color: "#ef4444" });
    core.deleteLabel(urgent1.id);
    const deleteLabelEvent = core
      .listEvents({ limit: 5 })
      .find((e) => e.action === "label.deleted");
    core.createLabel({ spaceId: space.id, name: "Urgent", color: "#ef4444" });
    expect(() => core.undoEvent(deleteLabelEvent?.id ?? "")).toThrow(
      "There is already a label “Urgent”. Rename it, and try again.",
    );
    expect(() => core.undoChange(deleteLabelEvent?.id ?? "")).toThrow(
      "There is already a label “Urgent”. Rename it, and try again.",
    );
  });
});
