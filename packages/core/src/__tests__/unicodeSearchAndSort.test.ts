import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { B4WorkError } from "../errors.ts";

describe("Unicode search in Trash & History, duplicate label checks, and natural sorting (#85)", () => {
  it("finds non-ASCII and accented titles in Trash across all five entity kinds", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space } = core.createSpace({ name: "Atelier Général", template: "project" });
      core.setModuleConfig("habits", { spaceId: space.id, enabled: true });
      core.setModuleConfig("cycles", { spaceId: space.id, enabled: true });

      // 1. Items
      const ruItem = core.createItem({ spaceId: space.id, title: "Купить краску" });
      const frItem = core.createItem({ spaceId: space.id, title: "Éclairage du salon" });
      const deItem = core.createItem({ spaceId: space.id, title: "Ölwechsel" });
      const wildItem = core.createItem({ spaceId: space.id, title: "100%_path\\file" });

      // 2. Pages
      const ruPage = core.createPage({ spaceId: space.id, title: "Купить краску — заметки" });
      const frPage = core.createPage({ spaceId: space.id, title: "Éclairage du salon (plan)" });
      const dePage = core.createPage({ spaceId: space.id, title: "Ölwechsel Checkliste" });

      // 3. Habits
      const ruHabit = core.createHabit({
        spaceId: space.id,
        title: "Купить свежие фрукты",
        targetPerWeek: 5,
      });
      const frHabit = core.createHabit({
        spaceId: space.id,
        title: "Éclairage matinal",
        targetPerWeek: 7,
      });
      const deHabit = core.createHabit({
        spaceId: space.id,
        title: "Ölwechsel prüfen",
        targetPerWeek: 1,
      });

      // 4. Cycles
      const ruCycle = core.createCycle({
        spaceId: space.id,
        name: "Купить материалы",
        startDate: "2026-12-01",
        endDate: "2026-12-14",
      });
      const frCycle = core.createCycle({
        spaceId: space.id,
        name: "Éclairage Printemps",
        startDate: "2026-12-15",
        endDate: "2026-12-28",
      });
      const deCycle = core.createCycle({
        spaceId: space.id,
        name: "Ölwechsel Herbst",
        startDate: "2026-11-01",
        endDate: "2026-11-14",
      });

      // 5. Spaces
      const ruSpace = core.createSpace({ name: "Купить дом", template: "project" }).space;
      const frSpace = core.createSpace({ name: "Éclairage Maison", template: "project" }).space;
      const deSpace = core.createSpace({ name: "Ölwechsel Werkstatt", template: "project" }).space;

      // Soft-delete all records
      for (const item of [ruItem, frItem, deItem, wildItem]) core.deleteItem(item.id);
      for (const page of [ruPage, frPage, dePage]) core.deletePage(page.id);
      for (const habit of [ruHabit, frHabit, deHabit]) core.deleteHabit(habit.id);
      for (const cycle of [ruCycle, frCycle, deCycle]) core.deleteCycle(cycle.id);
      for (const sp of [ruSpace, frSpace, deSpace]) core.deleteSpace(sp.id);

      const idsOf = (entityType: "item" | "page" | "space" | "habit" | "cycle", q: string) =>
        core.listTrash({ entityType, q, limit: 50 }).map((entry) => entry.id);

      // Cyrillic: exact case, lowercase, second word, and uppercase
      for (const q of ["Купить краску", "купить", "краску", "КУПИТЬ"]) {
        expect(idsOf("item", q)).toEqual([ruItem.id]);
      }
      for (const q of ["Купить", "купить", "КУПИТЬ"]) {
        expect(idsOf("page", q)).toEqual([ruPage.id]);
        expect(idsOf("habit", q)).toEqual([ruHabit.id]);
        expect(idsOf("cycle", q)).toEqual([ruCycle.id]);
        expect(idsOf("space", q)).toEqual([ruSpace.id]);
      }

      // French accents: exact case, lowercase, accent-stripped, and uppercase accent-stripped
      for (const q of ["Éclairage", "éclairage", "eclairage", "ECLAIRAGE"]) {
        expect(idsOf("item", q)).toEqual([frItem.id]);
        expect(idsOf("page", q)).toEqual([frPage.id]);
        expect(idsOf("habit", q)).toEqual([frHabit.id]);
        expect(idsOf("cycle", q)).toEqual([frCycle.id]);
        expect(idsOf("space", q)).toEqual([frSpace.id]);
      }

      // German umlaut: exact case, lowercase, accent-stripped, and uppercase accent-stripped
      for (const q of ["Ölwechsel", "ölwechsel", "olwechsel", "OLWECHSEL"]) {
        expect(idsOf("item", q)).toEqual([deItem.id]);
        expect(idsOf("page", q)).toEqual([dePage.id]);
        expect(idsOf("habit", q)).toEqual([deHabit.id]);
        expect(idsOf("cycle", q)).toEqual([deCycle.id]);
        expect(idsOf("space", q)).toEqual([deSpace.id]);
      }

      // Searching by accented Space name also matches trashed items/pages/habits/cycles inside it
      expect(idsOf("item", "general")).toContain(ruItem.id);
      expect(idsOf("page", "GENERAL")).toContain(frPage.id);
      expect(idsOf("habit", "Général")).toContain(deHabit.id);
      expect(idsOf("cycle", "general")).toContain(ruCycle.id);

      // LIKE wildcard characters (`%`, `_`, `\`) match literally without over-matching or erroring
      expect(idsOf("item", "%_")).toEqual([wildItem.id]);
      expect(idsOf("item", "\\")).toEqual([wildItem.id]);
      expect(idsOf("item", "100%_path\\")).toEqual([wildItem.id]);

      // Standalone combining mark does not match everything
      expect(core.listTrash({ q: "\u0301", limit: 50 })).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("finds non-ASCII and accented entries in History (listEvents and listHistory)", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const ruItem = core.createItem({ title: "Купить краску" });
      const frItem = core.createItem({ title: "Éclairage du salon" });
      const deItem = core.createItem({ title: "Ölwechsel" });
      const wildItem = core.createItem({ title: "Budget 50%_\\final" });

      for (const q of ["Купить краску", "купить", "краску", "КУПИТЬ"]) {
        const events = core.listEvents({ q, limit: 50 });
        expect(events.map((e) => e.entityId)).toEqual([ruItem.id]);
        const history = core.listHistory({ q, limit: 50 });
        expect(history.map((e) => e.entityId)).toEqual([ruItem.id]);
      }

      for (const q of ["Éclairage", "éclairage", "eclairage", "ECLAIRAGE"]) {
        const events = core.listEvents({ q, limit: 50 });
        expect(events.map((e) => e.entityId)).toEqual([frItem.id]);
      }

      for (const q of ["Ölwechsel", "ölwechsel", "olwechsel", "OLWECHSEL"]) {
        const events = core.listEvents({ q, limit: 50 });
        expect(events.map((e) => e.entityId)).toEqual([deItem.id]);
      }

      // Wildcard escaping (`%`, `_`, `\`)
      expect(core.listEvents({ q: "50%_\\", limit: 50 }).map((e) => e.entityId)).toEqual([
        wildItem.id,
      ]);
      expect(core.listEvents({ q: "\\", limit: 50 }).map((e) => e.entityId)).toEqual([wildItem.id]);
      expect(core.listEvents({ q: "\u0301", limit: 50 })).toEqual([]);
    } finally {
      core.close();
    }
  });

  it("refuses duplicate labels differing only by Unicode case in the same scope, across create/rename/undo", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const spaceA = core.createSpace({ name: "Space A", template: "project" }).space;
      const spaceB = core.createSpace({ name: "Space B", template: "project" }).space;

      // Space-scoped duplicates refused across Cyrillic, accented Latin, NFD/NFC, and ASCII
      const ru = core.createLabel({ spaceId: spaceA.id, name: "Срочно", color: "#ef4444" });
      const fr = core.createLabel({ spaceId: spaceA.id, name: "Élan", color: "#3b82f6" });
      core.createLabel({ spaceId: spaceA.id, name: "Urgent", color: "#f59e0b" });

      for (const dup of ["срочно", "СРОЧНО", "Срочно"]) {
        expect(() => core.createLabel({ spaceId: spaceA.id, name: dup })).toThrow(B4WorkError);
        expect(() => core.createLabel({ spaceId: spaceA.id, name: dup })).toThrow(
          `There is already a label "${dup}"`,
        );
      }

      for (const dup of ["élan", "ÉLAN", "E\u0301lan"]) {
        expect(() => core.createLabel({ spaceId: spaceA.id, name: dup })).toThrow(
          `There is already a label "${dup}"`,
        );
      }

      expect(() => core.createLabel({ spaceId: spaceA.id, name: "urgent" })).toThrow(
        'There is already a label "urgent"',
      );

      // Global duplicates are also refused in every alphabet
      core.createLabel({ spaceId: null, name: "Срочно" });
      expect(() => core.createLabel({ spaceId: null, name: "срочно" })).toThrow(
        'There is already a label "срочно"',
      );

      // Same name in a different Space is still allowed
      expect(core.createLabel({ spaceId: spaceB.id, name: "срочно" }).name).toBe("срочно");

      // Renaming another label in the same scope to a colliding case variant is refused
      const other = core.createLabel({ spaceId: spaceA.id, name: "Важно" });
      expect(() => core.updateLabel(other.id, { name: "срочно" })).toThrow(
        'There is already a label "срочно"',
      );
      expect(() => core.updateLabel(other.id, { name: "élan" })).toThrow(
        'There is already a label "élan"',
      );
      expect(() => core.updateLabel(other.id, { name: "E\u0301lan" })).toThrow(
        'There is already a label "E\u0301lan"',
      );

      // Case-only self-rename is still allowed when no other label conflicts
      const recased = core.updateLabel(ru.id, { name: "срочно" });
      expect(recased.name).toBe("срочно");

      // Promoting a Space label to global when a global Unicode case-variant exists is refused unless merging
      const spaceBPromo = core.createLabel({ spaceId: spaceB.id, name: "СРОЧНО-promo" });
      expect(() => core.promoteLabel(spaceBPromo.id, { name: "срочно" })).toThrow(
        /There is already a label "Срочно" in all Spaces/,
      );

      // Deleting a label lets a case-variant be created, and undoing the delete reports the conflict cleanly
      core.deleteLabel(fr.id);
      const delEvent = core
        .listEvents({ limit: 5 })
        .find((e) => e.action === "label.deleted" && e.entityId === fr.id);
      core.createLabel({ spaceId: spaceA.id, name: "élan" });
      expect(() => core.undoEvent(delEvent?.id ?? "")).toThrow(
        "There is already a label “élan”. Rename it, and try again.",
      );
    } finally {
      core.close();
    }
  });

  it("opens and works cleanly on an existing database that already contains a non-ASCII case pair", () => {
    const dir = mkdtempSync(join(tmpdir(), "b4work-legacy-labels-"));
    const dbPath = join(dir, "state.sqlite");
    try {
      const initial = new B4WorkCore(dbPath, { allowMigrate: true });
      const spaceId = initial.createSpace({ name: "Legacy", template: "project" }).space.id;
      const now = new Date().toISOString();

      // Simulate pre-fix rows created before Unicode case checks existed
      const insertStmt = initial.conn.db.prepare(
        `INSERT INTO labels (id, space_id, name, color, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      );
      insertStmt.run("legacy-ru-upper", spaceId, "Срочно", "#ef4444", now, now);
      insertStmt.run("legacy-ru-lower", spaceId, "срочно", "#3b82f6", now, now);
      insertStmt.run("legacy-fr-upper", spaceId, "Élan", "#10b981", now, now);
      insertStmt.run("legacy-fr-lower", spaceId, "élan", "#f59e0b", now, now);
      initial.close();

      // Reopen database: must NOT crash on open!
      const reopened = new B4WorkCore(dbPath);
      try {
        const listed = reopened.listLabels({ spaceId });
        expect(listed.map((l) => l.name)).toEqual(["élan", "Élan", "срочно", "Срочно"]);

        // Creating a third case variant in the same scope is refused
        expect(() => reopened.createLabel({ spaceId, name: "СРОЧНО" })).toThrow(
          'There is already a label "СРОЧНО"',
        );

        // Editing color on a pre-existing pair works cleanly (even when UI sends unchanged name alongside color)
        const recolored = reopened.updateLabel("legacy-ru-upper", {
          name: "Срочно",
          color: "#8b5cf6",
        });
        expect(recolored.color).toBe("#8b5cf6");

        // Renaming one of the legacy pair to a fresh name resolves the duplicate cleanly
        const renamed = reopened.updateLabel("legacy-ru-lower", { name: "Важно" });
        expect(renamed.name).toBe("Важно");

        // Merging a legacy pair into one label works cleanly
        const item = reopened.createItem({
          spaceId,
          title: "Tagged task",
          labelIds: ["legacy-fr-lower"],
        });
        const merged = reopened.mergeLabels({
          targetId: "legacy-fr-upper",
          sourceIds: ["legacy-fr-lower"],
        });
        expect(merged.label.name).toBe("Élan");
        expect(reopened.getItem(item.id)?.labelIds).toEqual(["legacy-fr-upper"]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sorts labels, title-sorted pages (including pagination), and proposal affected lists in natural Unicode + numeric order", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const space = core.createSpace({ name: "Sorting", template: "project" }).space;

      // Labels in scrambled insertion order
      const labelNames = [
        "zoo",
        "ärzte",
        "Zebra",
        "Urgent",
        "Élan",
        "École",
        "Äpfel",
        "Apfel",
        "Item 10",
        "Item 2",
        "Item 1",
      ];
      for (const name of labelNames) {
        core.createLabel({ spaceId: space.id, name });
      }
      // Global labels still appear before Space-scoped labels, also in natural order
      core.createLabel({ spaceId: null, name: "Äpfel" });
      core.createLabel({ spaceId: null, name: "Apfel" });
      core.createLabel({ spaceId: null, name: "zoo" });

      const sortedLabels = core.listLabels({ spaceId: space.id });
      expect(sortedLabels.map((l) => l.name)).toEqual([
        "Apfel",
        "Äpfel",
        "ärzte",
        "École",
        "Élan",
        "Item 1",
        "Item 2",
        "Item 10",
        "Urgent",
        "Zebra",
        "zoo",
      ]);

      const allLabels = core.listLabels({ spaceId: space.id, includeGlobal: true });
      expect(allLabels.slice(0, 3).map((l) => l.name)).toEqual(["Apfel", "Äpfel", "zoo"]);
      expect(allLabels.slice(3).map((l) => l.name)).toEqual([
        "Apfel",
        "Äpfel",
        "ärzte",
        "École",
        "Élan",
        "Item 1",
        "Item 2",
        "Item 10",
        "Urgent",
        "Zebra",
        "zoo",
      ]);

      // Pages sorted by title in scrambled insertion order, including both "Élan" and "élan"
      const pageTitles = [
        "zoo",
        "élan",
        "ärzte",
        "Zebra",
        "Urgent",
        "Élan",
        "École",
        "Äpfel",
        "Apfel",
        "Item 10",
        "Item 2",
        "Item 1",
      ];
      for (const title of pageTitles) {
        core.createPage({ spaceId: space.id, title });
      }

      const expectedPages = [
        "Apfel",
        "Äpfel",
        "ärzte",
        "École",
        "élan",
        "Élan",
        "Item 1",
        "Item 2",
        "Item 10",
        "Urgent",
        "Zebra",
        "zoo",
      ];
      expect(core.listPages({ spaceId: space.id, sort: "title" }).map((p) => p.title)).toEqual(
        expectedPages,
      );

      // Pagination across sort: "title" keeps "Äpfel" on page 1 right after "Apfel"
      const page1 = core.listPages({ spaceId: space.id, sort: "title", limit: 4, offset: 0 });
      const page2 = core.listPages({ spaceId: space.id, sort: "title", limit: 4, offset: 4 });
      const page3 = core.listPages({ spaceId: space.id, sort: "title", limit: 4, offset: 8 });
      expect(page1.map((p) => p.title)).toEqual(["Apfel", "Äpfel", "ärzte", "École"]);
      expect(page2.map((p) => p.title)).toEqual(["élan", "Élan", "Item 1", "Item 2"]);
      expect(page3.map((p) => p.title)).toEqual(["Item 10", "Urgent", "Zebra", "zoo"]);

      // Proposal affected items also sort titles in natural Unicode + numeric order
      const items = ["zoo", "Äpfel", "Item 10", "ärzte", "Apfel", "Item 2", "École"].map((title) =>
        core.createItem({ spaceId: space.id, title }),
      );
      const proposal = core.createProposal({
        spaceId: space.id,
        kind: "command",
        commandId: "items.bulk_update",
        title: "Update items",
        payload: { ids: items.map((i) => i.id), patch: { priority: "high" } },
      });
      const affected = core.computeProposalDiffs([proposal])[proposal.id]?.affected;
      expect(affected?.items.map((item) => item.title)).toEqual([
        "Apfel",
        "Äpfel",
        "ärzte",
        "École",
        "Item 2",
        "Item 10",
        "zoo",
      ]);

      // Space delete info sorts equal-count destination Spaces in natural Unicode + numeric order
      const destZoo = core.createSpace({ name: "zoo", template: "project" }).space;
      const destAepfel = core.createSpace({ name: "Äpfel", template: "project" }).space;
      const destApfel = core.createSpace({ name: "Apfel", template: "project" }).space;
      for (const dest of [destZoo, destAepfel, destApfel]) {
        const destItem = core.createItem({ spaceId: dest.id, title: `Task in ${dest.name}` });
        core.createPage({
          spaceId: space.id,
          title: `Note for ${dest.name}`,
          linkedItemId: destItem.id,
        });
      }
      expect(core.getSpaceDeleteInfo(space.id).externalLinkedPages.map((e) => e.spaceName)).toEqual(
        ["Apfel", "Äpfel", "zoo"],
      );
    } finally {
      core.close();
    }
  });
});
