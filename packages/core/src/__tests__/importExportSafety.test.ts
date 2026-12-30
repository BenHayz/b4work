import {
  describeImportInFileLines,
  describeImportSpaceRouting,
} from "@b4work/contracts/importPreview";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { B4WorkError } from "../errors.ts";
import { commitWorkspaceImport, MAX_IMPORT_BYTES, previewWorkspaceImport } from "../importer.ts";

describe("Issues #106 & #186: Lossless large JSON import/export, idempotency, Trash & safe Space matching", () => {
  it("exports compactly without events/pageRevisions or per-Space modules and round-trips a large workspace (45 Spaces, 1,200+ items, 25k notes, 220k page, 3k field, 800 habit days) without truncation or orphaned Intake items", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const spaceIds: string[] = [];
      for (let s = 0; s < 45; s += 1) {
        const sp = src.createSpace({ name: `Area ${s + 1}`, template: "project" });
        spaceIds.push(sp.space.id);
      }
      const firstSpaceId = spaceIds[0] as string;
      const lastSpaceId = spaceIds[44] as string;

      // Custom field with 3,000-char text value
      src.createFieldDefinition({
        spaceId: firstSpaceId,
        key: "summary_note",
        label: "Summary note",
        type: "text",
      });
      const longFieldText = "F".repeat(3_000);
      const longNoteText = "N".repeat(25_000);

      // 1,200+ items spread across all 45 Spaces, plus 2 true Intake items
      const specialItem = src.createItem({
        spaceId: firstSpaceId,
        title: "Long Notes & Field Item",
        description: longNoteText,
        fields: { summary_note: longFieldText },
      });
      const specialSubtask = src.createItem({
        spaceId: firstSpaceId,
        parentId: specialItem.id,
        title: "Linked Subtask",
      });
      const specialComment = src.createItemComment({
        itemId: specialItem.id,
        body: "Keep my original comment ID",
        kind: "note",
      });
      const specialFocus = src.logManualFocusSession({
        spaceId: firstSpaceId,
        itemId: specialItem.id,
        dateKey: "2026-12-20",
        actualMinutes: 30,
        label: "Deep session",
      });

      src.runInTransaction(() => {
        for (let i = 0; i < 1215; i += 1) {
          const sid = spaceIds[i % spaceIds.length] as string;
          src.createItem({
            spaceId: sid,
            title: `Task ${i + 1}`,
          });
        }
      });
      src.createItem({ spaceId: null, title: "True Intake One" });
      src.createItem({ spaceId: null, title: "True Intake Two" });

      // 220,000-char page in the 45th Space + edits to create multiple pageRevisions
      const longPageText = `${"# Big Spec\n\n"}${"P".repeat(220_000)}`;
      const bigPage = src.createPage({
        spaceId: lastSpaceId,
        kind: "doc",
        title: "Huge Specification",
        contentMd: "Draft 1",
      });
      src.updatePage(bigPage.id, { contentMd: longPageText });

      // Habit with 800 logged days (exceeds legacy 730-day cap)
      const lifeSpace = src.createSpace({ name: "Health Area", template: "life_area" });
      const habit = src.createHabit({
        spaceId: lifeSpace.space.id,
        title: "Daily Mobility",
        targetPerWeek: 7,
      });
      const habitDays: Array<{ dateKey: string; completed: boolean; note: string }> = [];
      const startEpoch = Date.UTC(2024, 9, 1);
      for (let d = 0; d < 800; d += 1) {
        const dt = new Date(startEpoch + d * 86_400_000);
        const dk = dt.toISOString().slice(0, 10);
        habitDays.push({ dateKey: dk, completed: true, note: d === 799 ? "Latest day kept!" : "" });
      }
      src.insertImportedHabitEntries(habit.id, habitDays);

      // Default export omits events & pageRevisions and deduplicates modules
      const exported = buildWorkspaceJsonExport(src);
      expect(exported.events).toBeUndefined();
      expect(exported.pageRevisions).toBeUndefined();
      expect(exported.modules.length).toBeGreaterThan(0);
      expect(exported.spaces).toHaveLength(47);
      expect(exported.spaces.every((sp) => !("modules" in sp))).toBe(true);

      // Opt-in includeHistory still provides events & pageRevisions when requested internally
      const exportedWithHistory = buildWorkspaceJsonExport(src, { includeHistory: true });
      expect((exportedWithHistory.events?.length ?? 0) > 1000).toBe(true);
      expect((exportedWithHistory.pageRevisions?.length ?? 0) >= 2).toBe(true);

      const jsonText = JSON.stringify(exported);
      expect(Buffer.byteLength(jsonText, "utf8")).toBeLessThan(
        Buffer.byteLength(JSON.stringify(exportedWithHistory, null, 2), "utf8"),
      );

      // Preview & commit into fresh workspace: ZERO truncation, ZERO warnings!
      const preview = previewWorkspaceImport(dst, { format: "auto", content: jsonText });
      expect(preview.detectedFormat).toBe("b4work_json");
      expect(preview.truncated).toBeUndefined();
      expect(preview.warnings).toEqual([]);
      expect(preview.counts.spacesToCreate).toBe(47);
      expect(preview.counts.items + preview.counts.subtasks).toBe(1219);
      expect(preview.counts.pages).toBe(1);
      expect(preview.counts.habits).toBe(1);
      expect(preview.counts.habitEntries).toBe(800);
      expect(preview.counts.comments).toBe(1);
      expect(preview.counts.focusSessions).toBe(1);
      expect(preview.inFile?.items).toBe(1219);
      expect(describeImportInFileLines(preview)).toEqual([]);

      const committed = commitWorkspaceImport(dst, { format: "auto", content: jsonText });
      expect(committed.truncated).toBeUndefined();
      expect(committed.warnings).toEqual([]);
      expect(committed.created.spaces).toBe(47);
      expect(committed.created.items + committed.created.subtasks).toBe(1219);
      expect(committed.created.pages).toBe(1);
      expect(committed.created.habits).toBe(1);
      expect(committed.created.habitEntries).toBe(800);
      expect(committed.created.comments).toBe(1);
      expect(committed.created.focusSessions).toBe(1);

      // ZERO orphaned items in Intake (only the 2 true Intake items are in the Inbox list)
      const intakeItems = dst.listItems({ intakeOnly: true, includeCompleted: true, limit: 1000 });
      expect(intakeItems.map((i) => i.title).sort()).toEqual([
        "True Intake One",
        "True Intake Two",
      ]);

      // Preserved IDs & full untruncated texts & all 800 habit days (including the newest!)
      expect(dst.getSpace(firstSpaceId)?.name).toBe("Area 1");
      expect(dst.getSpace(lastSpaceId)?.name).toBe("Area 45");
      const dstSpecial = dst.getItem(specialItem.id);
      expect(dstSpecial?.description.length).toBe(25_000);
      expect(dstSpecial?.description).toBe(longNoteText);
      expect(dstSpecial?.fields.summary_note).toBe(longFieldText);
      expect(dst.getItem(specialSubtask.id)?.parentId).toBe(specialItem.id);
      expect(dst.listItemComments(specialItem.id)[0]?.id).toBe(specialComment.id);
      expect(dst.listFocusSessions({ dateKey: "2026-12-20" })[0]?.id).toBe(specialFocus.id);

      const dstPage = dst.getPage(bigPage.id);
      expect(dstPage?.spaceId).toBe(lastSpaceId);
      expect(dstPage?.contentMd).toBe(longPageText);

      const dstHabit = dst.getHabit(habit.id);
      expect(dstHabit?.title).toBe("Daily Mobility");
      const dstHabitEntryCount = (
        dst.conn.db
          .prepare("SELECT COUNT(*) AS cnt FROM habit_entries WHERE habit_id = ?")
          .get(habit.id) as { cnt: number }
      ).cnt;
      expect(dstHabitEntryCount).toBe(800);
      const newestEntry = dst.conn.db
        .prepare("SELECT note FROM habit_entries WHERE habit_id = ? ORDER BY date_key DESC LIMIT 1")
        .get(habit.id) as { note: string };
      expect(newestEntry.note).toBe("Latest day kept!");
    } finally {
      src.close();
      dst.close();
    }
  });

  it("re-imports idempotently with 0 duplicates, respects Trash and reports 'N are in the Trash here', and restores purged records with original IDs", () => {
    const core = new B4WorkCore(":memory:");
    const secondDb = new B4WorkCore(":memory:");
    try {
      const sp = core.createSpace({ name: "Home", template: "life_area" });
      core.setModuleConfig("pages", { spaceId: sp.space.id, enabled: true });
      const keepParent = core.createItem({ spaceId: sp.space.id, title: "Keep Parent" });
      const keepSub = core.createItem({
        spaceId: sp.space.id,
        parentId: keepParent.id,
        title: "Keep Subtask",
      });
      const trashA = core.createItem({ spaceId: sp.space.id, title: "Trashed One" });
      const trashB = core.createItem({ spaceId: sp.space.id, title: "Trashed Two" });
      const trashC = core.createItem({ spaceId: sp.space.id, title: "Trashed Three" });
      const purgedItem = core.createItem({ spaceId: sp.space.id, title: "Purged Missing Item" });

      const keepPage = core.createPage({
        spaceId: sp.space.id,
        title: "Keep Note",
        contentMd: "Still here",
      });
      const trashPage = core.createPage({
        spaceId: sp.space.id,
        title: "Trashed Note",
        contentMd: "In trash",
      });
      const purgedPage = core.createPage({
        spaceId: sp.space.id,
        title: "Purged Note",
        contentMd: "Come back",
      });
      core.upsertDailyLog({ dateKey: "2026-12-24", spaceId: null, contentMd: "My day" });
      const hab = core.createHabit({ spaceId: sp.space.id, title: "Read" });
      core.logHabit({ habitId: hab.id, dateKey: "2026-12-24", completed: true });
      core.createItemComment({ itemId: keepParent.id, body: "First comment", kind: "note" });
      core.logManualFocusSession({
        spaceId: sp.space.id,
        itemId: keepParent.id,
        dateKey: "2026-12-24",
        actualMinutes: 25,
        label: "Reading",
      });

      const exported = JSON.stringify(buildWorkspaceJsonExport(core));

      // 1. Re-import into SAME workspace immediately -> 0 added, 0 duplicates, 0 warnings!
      const samePrev = previewWorkspaceImport(core, { format: "b4work_json", content: exported });
      expect(samePrev.counts.spacesToCreate).toBe(0);
      expect(samePrev.counts.items).toBe(0);
      expect(samePrev.counts.subtasks).toBe(0);
      expect(samePrev.counts.pages).toBe(0);
      expect(samePrev.counts.habits).toBe(0);
      expect(samePrev.counts.habitEntries ?? 0).toBe(0);
      expect(samePrev.counts.comments ?? 0).toBe(0);
      expect(samePrev.counts.focusSessions ?? 0).toBe(0);
      expect(samePrev.warnings).toEqual([]);
      expect(samePrev.alreadyPresent?.items).toBe(6);
      expect(samePrev.alreadyPresent?.pages).toBe(4);

      const sameCommit = commitWorkspaceImport(core, { format: "b4work_json", content: exported });
      expect(sameCommit.created.items).toBe(0);
      expect(sameCommit.created.subtasks).toBe(0);
      expect(sameCommit.created.pages).toBe(0);
      expect(sameCommit.created.habits).toBe(0);
      expect(sameCommit.created.habitEntries ?? 0).toBe(0);
      expect(sameCommit.created.comments ?? 0).toBe(0);
      expect(sameCommit.created.focusSessions ?? 0).toBe(0);
      expect(core.listItems({ spaceId: sp.space.id, includeCompleted: true })).toHaveLength(6);

      // 2. Move 3 items + 1 page to Trash, and permanently purge 1 item + 1 page
      core.deleteItem(trashA.id);
      core.deleteItem(trashB.id);
      core.deleteItem(trashC.id);
      core.deletePage(trashPage.id);
      core.conn.db.prepare("DELETE FROM items WHERE id = ?").run(purgedItem.id);
      core.conn.db.prepare("DELETE FROM pages WHERE id = ?").run(purgedPage.id);

      const trashPrev = previewWorkspaceImport(core, { format: "b4work_json", content: exported });
      expect(trashPrev.counts.items).toBe(1);
      expect(trashPrev.counts.subtasks).toBe(0);
      expect(trashPrev.counts.pages).toBe(1);
      expect(trashPrev.inTrash?.items).toBe(3);
      expect(trashPrev.inTrash?.pages).toBe(1);
      expect(trashPrev.warnings.some((w) => w.includes("4 are in the Trash here"))).toBe(true);
      const inFileLines = describeImportInFileLines(trashPrev);
      expect(inFileLines.some((l) => l.includes("3 are in the Trash here"))).toBe(true);
      expect(inFileLines.some((l) => l.includes("1 is in the Trash here"))).toBe(true);

      const restoreCommit = commitWorkspaceImport(core, {
        format: "b4work_json",
        content: exported,
      });
      expect(restoreCommit.created.items).toBe(1);
      expect(restoreCommit.created.pages).toBe(1);
      // Purged records restored with their EXACT original IDs
      expect(core.getItem(purgedItem.id)?.title).toBe("Purged Missing Item");
      expect(core.getPage(purgedPage.id)?.title).toBe("Purged Note");
      // Trashed records stay in Trash — NOT resurrected and NOT duplicated!
      expect(core.getItem(trashA.id)).toBeNull();
      expect(core.getItem(trashB.id)).toBeNull();
      expect(core.getItem(trashC.id)).toBeNull();
      expect(core.getPage(trashPage.id)).toBeNull();
      const trashRows = core.conn.db
        .prepare("SELECT id FROM items WHERE deleted_at IS NOT NULL")
        .all() as Array<{ id: string }>;
      expect(trashRows.map((r) => r.id).sort()).toEqual([trashA.id, trashB.id, trashC.id].sort());
      // Active items unchanged, no duplicates
      expect(core.listItems({ spaceId: sp.space.id, includeCompleted: true })).toHaveLength(3);
      expect(core.getItem(keepSub.id)?.parentId).toBe(keepParent.id);
      expect(core.getPage(keepPage.id)?.title).toBe("Keep Note");

      // 3. Importing the same file TWICE into a fresh workspace adds 0 duplicates on the 2nd pass!
      const firstFresh = commitWorkspaceImport(secondDb, {
        format: "b4work_json",
        content: exported,
      });
      expect(firstFresh.created.items + firstFresh.created.subtasks).toBe(6);
      const secondFresh = commitWorkspaceImport(secondDb, {
        format: "b4work_json",
        content: exported,
      });
      expect(secondFresh.created.spaces).toBe(0);
      expect(secondFresh.created.items).toBe(0);
      expect(secondFresh.created.subtasks).toBe(0);
      expect(secondFresh.created.pages).toBe(0);
      expect(secondFresh.created.habits).toBe(0);
      expect(secondFresh.created.habitEntries ?? 0).toBe(0);
      expect(secondFresh.created.comments ?? 0).toBe(0);
      expect(secondFresh.created.focusSessions ?? 0).toBe(0);
    } finally {
      core.close();
      secondDb.close();
    }
  });

  it("never drops items or pages into Intake when a Space is skipped, emits grouped data-loss warnings first, and enforces 2 MiB on third-party formats while allowing >2 MiB B4Work JSON", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const s1 = src.createSpace({ name: "Kitchen", template: "project" });
      const s2 = src.createSpace({ name: "Garage", template: "project" });
      const s3 = src.createSpace({ name: "Warehouse", template: "project" });

      src.createItem({ spaceId: s1.space.id, title: "Kitchen item 1" });
      src.createItem({ spaceId: s2.space.id, title: "Garage item 1" });
      const whParent = src.createItem({ spaceId: s3.space.id, title: "Warehouse crate 1" });
      src.createItem({ spaceId: s3.space.id, parentId: whParent.id, title: "Warehouse subcrate" });
      src.createItem({ spaceId: s3.space.id, title: "Warehouse crate 2" });
      src.createPage({ spaceId: s3.space.id, title: "Warehouse inventory", contentMd: "Crates" });
      src.createItem({ spaceId: null, title: "Actual Intake Task" });

      const exported = JSON.stringify(buildWorkspaceJsonExport(src));

      // Force maxSpaces: 3 (Personal + Kitchen + Garage) so "Warehouse" is skipped
      const preview = previewWorkspaceImport(
        dst,
        { format: "b4work_json", content: exported },
        { limits: { maxSpaces: 3 } },
      );
      expect(preview.truncated).toBe(true);
      expect(preview.counts.spacesToCreate).toBe(3);
      expect(preview.counts.items + preview.counts.subtasks).toBe(3); // 1 Kitchen + 1 Garage + 1 Intake
      expect(preview.counts.pages).toBe(0);
      expect(preview.inFile?.spaces).toBe(4);
      expect(preview.inFile?.items).toBe(6);
      expect(preview.inFile?.pages).toBe(1);
      expect(preview.warnings[0]).toBe("1 Space was left out (limit is 3 per import).");
      expect(preview.warnings[1]).toContain("3 items and 1 page were left out");
      expect(preview.warnings[1]).toContain("Space was skipped");

      const committed = commitWorkspaceImport(
        dst,
        { format: "b4work_json", content: exported },
        { limits: { maxSpaces: 3 } },
      );
      expect(committed.truncated).toBe(true);
      // Warehouse's 3 items and 1 page MUST NOT land in Intake or Personal!
      const allDstItems = dst.listItems({ includeCompleted: true });
      expect(allDstItems.map((i) => i.title).sort()).toEqual([
        "Actual Intake Task",
        "Garage item 1",
        "Kitchen item 1",
      ]);
      expect(dst.listPages()).toHaveLength(0);

      // Third-party CSV with 600 rows produces ONE grouped warning ("100 items were left out"), not 100 warnings!
      const csvRows = ["Title,Priority"];
      for (let i = 1; i <= 600; i += 1) csvRows.push(`CSV Task ${i},medium`);
      const csvPrev = previewWorkspaceImport(dst, {
        format: "generic_csv",
        content: csvRows.join("\n"),
      });
      expect(csvPrev.truncated).toBe(true);
      expect(csvPrev.inFile?.items).toBe(600);
      expect(csvPrev.counts.items).toBe(500);
      expect(csvPrev.warnings).toEqual(["100 items were left out (limit is 500 per import)."]);
      expect(describeImportInFileLines(csvPrev)).toEqual([
        "600 items in the file, 500 would be added",
      ]);

      // Third-party > 2 MiB refused, while > 2 MiB B4Work JSON succeeds!
      const hugeCsv = `Title,Description\nBig,${"x".repeat(MAX_IMPORT_BYTES + 1024)}\n`;
      expect(() => previewWorkspaceImport(dst, { format: "auto", content: hugeCsv })).toThrow(
        B4WorkError,
      );
      const hugeTrello = JSON.stringify({
        name: "Big Board",
        lists: [{ id: "l1", name: "Todo", closed: false }],
        cards: [
          { id: "c1", idList: "l1", name: "Card", desc: "t".repeat(MAX_IMPORT_BYTES + 1024) },
        ],
      });
      expect(() => previewWorkspaceImport(dst, { format: "auto", content: hugeTrello })).toThrow(
        B4WorkError,
      );

      const bigB4WorkJson = JSON.stringify({
        schemaVersion: 2,
        spaces: [],
        labels: [],
        items: [],
        pages: [
          {
            id: "big-page-over-2mb",
            spaceId: null,
            kind: "doc",
            title: "Over 2 MiB Page",
            contentMd: "A".repeat(MAX_IMPORT_BYTES + 50_000),
          },
        ],
        habits: [],
      });
      const bigPrev = previewWorkspaceImport(dst, { format: "auto", content: bigB4WorkJson });
      expect(bigPrev.detectedFormat).toBe("b4work_json");
      expect(bigPrev.counts.pages).toBe(1);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("Issue #186: matches Spaces by ID first then case-insensitive display name (never slug alone), enforces 1-to-1 matching, and shows exact Space routing in preview", () => {
    // Case 1: Cyrillic Spaces ("Дом" and "Работа") with colliding ASCII fallback slugs ("space" / "space-2")
    const srcCyrillic = new B4WorkCore(":memory:");
    const dstCyrillic = new B4WorkCore(":memory:");
    try {
      const dom = srcCyrillic.createSpace({ name: "Дом", template: "project" });
      const rabotaSrc = srcCyrillic.createSpace({ name: "Работа", template: "project" });
      expect(dom.space.slug).toBe("space");
      expect(rabotaSrc.space.slug).toBe("space-2");
      srcCyrillic.createItem({ spaceId: dom.space.id, title: "Полить цветы" });
      srcCyrillic.createItem({ spaceId: dom.space.id, title: "Купить лампу" });
      srcCyrillic.createItem({ spaceId: rabotaSrc.space.id, title: "Позвонить клиенту" });

      const rabotaDst = dstCyrillic.createSpace({ name: "Работа", template: "project" });
      expect(rabotaDst.space.slug).toBe("space"); // Same slug as "Дом" in the file!
      dstCyrillic.createItem({ spaceId: rabotaDst.space.id, title: "Отправить счёт" });

      const payload = JSON.stringify(buildWorkspaceJsonExport(srcCyrillic));
      const preview = previewWorkspaceImport(dstCyrillic, {
        format: "b4work_json",
        content: payload,
      });
      expect(preview.counts.spacesToCreate).toBe(1);
      expect(preview.spaceNames).toEqual(["Дом"]);
      const routing = describeImportSpaceRouting(preview.spaceDestinations);
      expect(routing.existingLines).toEqual(["1 item into Работа, which is already here"]);
      expect(routing.newSummary).toBe("2 items into 1 new Space");
      expect(routing.newSpaces.map((s) => s.name)).toEqual(["Дом"]);

      const committed = commitWorkspaceImport(dstCyrillic, {
        format: "b4work_json",
        content: payload,
      });
      expect(committed.created.spaces).toBe(1);
      const spacesAfter = dstCyrillic.listSpaces();
      expect(spacesAfter.map((s) => s.name).sort()).toEqual(["Дом", "Работа"]);
      const domAfter = spacesAfter.find((s) => s.name === "Дом");
      const rabotaAfter = spacesAfter.find((s) => s.name === "Работа");
      expect(
        dstCyrillic
          .listItems({ spaceId: domAfter?.id })
          .map((i) => i.title)
          .sort(),
      ).toEqual(["Купить лампу", "Полить цветы"]);
      expect(
        dstCyrillic
          .listItems({ spaceId: rabotaAfter?.id })
          .map((i) => i.title)
          .sort(),
      ).toEqual(["Отправить счёт", "Позвонить клиенту"]);
    } finally {
      srcCyrillic.close();
      dstCyrillic.close();
    }

    // Case 2: Renamed Space ("Shop" -> "Garden", slug still "shop") MUST NOT absorb "Shop" from another workspace,
    //         while a file from the SAME workspace (same Space ID) DOES match "Garden" by ID!
    const otherWs = new B4WorkCore(":memory:");
    const myWs = new B4WorkCore(":memory:");
    try {
      const otherShop = otherWs.createSpace({ name: "Shop", template: "project" });
      otherWs.createItem({ spaceId: otherShop.space.id, title: "Pack orders" });
      const otherExport = JSON.stringify(buildWorkspaceJsonExport(otherWs));

      const myShop = myWs.createSpace({ name: "Shop", template: "project" });
      expect(myShop.space.slug).toBe("shop");
      const myItem = myWs.createItem({ spaceId: myShop.space.id, title: "Order flour" });
      const sameWsExportBeforeRename = JSON.stringify(buildWorkspaceJsonExport(myWs));

      // Rename "Shop" -> "Garden" (slug stays "shop"!)
      myWs.updateSpace(myShop.space.id, { name: "Garden" });
      expect(myWs.getSpace(myShop.space.id)?.slug).toBe("shop");

      // Import from OTHER workspace: "Shop" (different ID, slug "shop") stays a NEW Space!
      const otherPrev = previewWorkspaceImport(myWs, {
        format: "b4work_json",
        content: otherExport,
      });
      expect(otherPrev.counts.spacesToCreate).toBe(1);
      expect(describeImportSpaceRouting(otherPrev.spaceDestinations).existingLines).toEqual([]);
      expect(describeImportSpaceRouting(otherPrev.spaceDestinations).newSummary).toBe(
        "1 item into 1 new Space",
      );

      commitWorkspaceImport(myWs, { format: "b4work_json", content: otherExport });
      const gardenAfterOther = myWs.getSpace(myShop.space.id);
      const newShopAfterOther = myWs.listSpaces().find((s) => s.name === "Shop");
      expect(gardenAfterOther?.name).toBe("Garden");
      expect(newShopAfterOther).toBeTruthy();
      expect(myWs.listItems({ spaceId: gardenAfterOther?.id }).map((i) => i.title)).toEqual([
        "Order flour",
      ]);
      expect(myWs.listItems({ spaceId: newShopAfterOther?.id }).map((i) => i.title)).toEqual([
        "Pack orders",
      ]);

      // Purge myItem and re-import SAME workspace export (which still calls myShop "Shop", with ID myShop.space.id)
      // -> matches "Garden" by ID (NOT the newly created "Shop" by name)!
      myWs.conn.db.prepare("DELETE FROM items WHERE id = ?").run(myItem.id);
      const samePrev = previewWorkspaceImport(myWs, {
        format: "b4work_json",
        content: sameWsExportBeforeRename,
      });
      expect(samePrev.counts.spacesToCreate).toBe(0);
      expect(describeImportSpaceRouting(samePrev.spaceDestinations).existingLines).toEqual([
        '1 item into Garden, which is already here (named "Shop" in the file)',
      ]);
      commitWorkspaceImport(myWs, {
        format: "b4work_json",
        content: sameWsExportBeforeRename,
      });
      expect(myWs.getItem(myItem.id)?.spaceId).toBe(myShop.space.id);
    } finally {
      otherWs.close();
      myWs.close();
    }

    // Case 3: Two Spaces named "Garden" in the file stay TWO distinct Spaces (both into empty DB and into DB with 1 existing "Garden")!
    const dupSrc = new B4WorkCore(":memory:");
    const emptyDst = new B4WorkCore(":memory:");
    const oneGardenDst = new B4WorkCore(":memory:");
    try {
      const g1 = dupSrc.createSpace({ name: "Garden", template: "project" });
      const g2 = dupSrc.createSpace({ name: "Garden", template: "project" });
      dupSrc.createItem({ spaceId: g1.space.id, title: "Front tomatoes" });
      dupSrc.createItem({ spaceId: g2.space.id, title: "Back herbs" });
      const dupExport = JSON.stringify(buildWorkspaceJsonExport(dupSrc));

      // Into empty DB: preview says 2 new Spaces, commit creates 2 separate Spaces
      const emptyPrev = previewWorkspaceImport(emptyDst, {
        format: "b4work_json",
        content: dupExport,
      });
      expect(emptyPrev.counts.spacesToCreate).toBe(2);
      expect(describeImportSpaceRouting(emptyPrev.spaceDestinations).newSummary).toBe(
        "2 items into 2 new Spaces",
      );
      commitWorkspaceImport(emptyDst, { format: "b4work_json", content: dupExport });
      const emptySpaces = emptyDst.listSpaces().filter((s) => s.name === "Garden");
      expect(emptySpaces).toHaveLength(2);
      expect(
        emptySpaces.map((s) => emptyDst.listItems({ spaceId: s.id }).map((i) => i.title)).sort(),
      ).toEqual([["Back herbs"], ["Front tomatoes"]]);

      // Into DB with 1 existing "Garden": existing absorbs at most ONE, second stays a distinct new Space!
      const existingGarden = oneGardenDst.createSpace({ name: "Garden", template: "project" });
      oneGardenDst.createItem({ spaceId: existingGarden.space.id, title: "Existing mulch" });
      const onePrev = previewWorkspaceImport(oneGardenDst, {
        format: "b4work_json",
        content: dupExport,
      });
      expect(onePrev.counts.spacesToCreate).toBe(1);
      const oneRouting = describeImportSpaceRouting(onePrev.spaceDestinations);
      expect(oneRouting.existingLines).toEqual(["1 item into Garden, which is already here"]);
      expect(oneRouting.newSummary).toBe("1 item into 1 new Space");

      const oneCommit = commitWorkspaceImport(oneGardenDst, {
        format: "b4work_json",
        content: dupExport,
      });
      expect(oneCommit.created.spaces).toBe(1);
      const allGardens = oneGardenDst.listSpaces().filter((s) => s.name === "Garden");
      expect(allGardens).toHaveLength(2);
      expect(
        oneGardenDst
          .listItems({ spaceId: existingGarden.space.id })
          .map((i) => i.title)
          .sort(),
      ).toEqual(["Existing mulch", "Front tomatoes"]);
      const secondGarden = allGardens.find((s) => s.id !== existingGarden.space.id);
      expect(oneGardenDst.listItems({ spaceId: secondGarden?.id }).map((i) => i.title)).toEqual([
        "Back herbs",
      ]);
    } finally {
      dupSrc.close();
      emptyDst.close();
      oneGardenDst.close();
    }
  });
});
