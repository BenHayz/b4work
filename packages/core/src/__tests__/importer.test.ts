import { readSavedViews } from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { B4WorkError } from "../errors.ts";
import { commitWorkspaceImport, parseCsv, previewWorkspaceImport } from "../importer.ts";

describe("Wave 12D: Universal Local Importer", () => {
  it("parses RFC 4180 CSV with BOM, CRLF, quoted commas, newlines, and escaped double quotes", () => {
    const csv = '\uFEFFTitle,Notes\r\n"Ship ""v0.5"", fast","Line 1\nLine 2"\r\nPlain,Simple\r\n';
    const rows = parseCsv(csv);
    expect(rows).toEqual([
      ["Title", "Notes"],
      ['Ship "v0.5", fast', "Line 1\nLine 2"],
      ["Plain", "Simple"],
    ]);
  });

  it("imports Linear CSV with labels, priorities, statuses, and parent-child subtasks atomically with Undo/Redo Batch", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "Eng", template: "project" });
      const linearCsv = [
        "Identifier,Title,Description,Status,Priority,Labels,Due Date,Parent issue",
        'ENG-1,Build v0.5 Importer,"Core parser, safe & fast",In Progress,High,"backend, importer",2026-12-30,',
        'ENG-2,Add CSV test suite,Cover RFC 4180,Done,Medium,"backend",2026-12-28,ENG-1',
        'ENG-3,"=HYPERLINK(""http://evil.example"",""Click"")",Safe note @ben -10C,Backlog,Urgent,"security",',
      ].join("\n");

      const preview = previewWorkspaceImport(core, {
        format: "auto",
        content: linearCsv,
        targetSpaceId: work.space.id,
      });
      expect(preview.detectedFormat).toBe("linear_csv");
      expect(preview.counts.items).toBe(2);
      expect(preview.counts.subtasks).toBe(1);
      expect(preview.counts.labelsToCreate).toBe(3);
      // Preview is strictly read-only
      expect(core.listItems({ spaceId: work.space.id })).toHaveLength(0);

      const res = commitWorkspaceImport(core, {
        format: "auto",
        content: linearCsv,
        targetSpaceId: work.space.id,
      });
      expect(res.detectedFormat).toBe("linear_csv");
      expect(res.created.items).toBe(2);
      expect(res.created.subtasks).toBe(1);
      expect(res.created.labels).toBe(3);

      const allItems = core.listItems({ spaceId: work.space.id, includeCompleted: true });
      const parent = allItems.find((i) => i.title === "ENG-1 Build v0.5 Importer");
      const sub = allItems.find((i) => i.title === "ENG-2 Add CSV test suite");
      const formulaItem = allItems.find((i) => i.title.includes("HYPERLINK"));
      expect(parent?.priority).toBe("high");
      expect(parent?.labelIds).toHaveLength(2);
      expect(sub?.parentId).toBe(parent?.id);
      expect(sub?.completedAt).toBeTruthy();
      // Spreadsheet formula leading `=` stripped while benign `@ben -10C` stays intact!
      expect(formulaItem?.title.startsWith("=")).toBe(false);
      expect(formulaItem?.description).toBe("Safe note @ben -10C");

      // Full atomic Undo Batch -> Redo Batch -> Undo Batch!
      core.undoBatch(res.batchId);
      expect(core.listItems({ spaceId: work.space.id, includeCompleted: true })).toHaveLength(0);
      expect(core.listLabels({ spaceId: work.space.id })).toHaveLength(0);

      core.redoBatch(res.batchId);
      expect(core.listItems({ spaceId: work.space.id, includeCompleted: true })).toHaveLength(3);
      expect(core.listLabels({ spaceId: work.space.id })).toHaveLength(3);
    } finally {
      core.close();
    }
  });

  it("imports Todoist CSV (inverted priority 1..4, INDENT subtasks, sections, notes, inline @labels) and Trello JSON (cards + checklists -> subtasks)", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "TodoWork", template: "project" });
      const todoistCsv = [
        "TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE",
        "section,Launch Prep,,,,,,,,",
        "task,Deploy local daemon @ops,Main rollout,1,1,,,2026-12-24,,",
        "note,Check WAL mode first,,,,,,,,",
        "task,Verify health endpoint,,2,2,,,,,",
        "task,Write changelog,,4,1,,,,,",
      ].join("\n");

      const tdRes = commitWorkspaceImport(core, {
        format: "auto",
        content: todoistCsv,
        targetSpaceId: work.space.id,
      });
      expect(tdRes.detectedFormat).toBe("todoist_csv");
      expect(tdRes.created.items).toBe(2);
      expect(tdRes.created.subtasks).toBe(1);

      const tdItems = core.listItems({ spaceId: work.space.id });
      const deploy = tdItems.find((i) => i.title === "Deploy local daemon");
      const verify = tdItems.find((i) => i.title === "Verify health endpoint");
      const changelog = tdItems.find((i) => i.title === "Write changelog");
      expect(deploy?.priority).toBe("urgent");
      expect(deploy?.scheduledFor).toBe("2026-12-24");
      expect(deploy?.description).toContain("Section: Launch Prep");
      const deployComments = deploy ? core.listItemComments(deploy.id) : [];
      expect(deployComments.map((c) => c.body)).toContain("Check WAL mode first");
      expect(deploy?.labelIds).toHaveLength(1);
      expect(verify?.parentId).toBe(deploy?.id);
      expect(verify?.priority).toBe("high");
      expect(changelog?.priority).toBe("none");

      // Trello Board JSON (auto-creates Space, labels, open cards, and checklist subtasks; skips closed cards!)
      const trelloJson = JSON.stringify({
        name: "Product Board",
        desc: "Roadmap",
        lists: [
          { id: "l1", name: "Doing", closed: false },
          { id: "l2", name: "Archived List", closed: true },
        ],
        labels: [{ id: "tl1", name: "Frontend", color: "purple" }],
        cards: [
          {
            id: "c1",
            idList: "l1",
            name: "Polish Calendar",
            desc: "Keyboard nav",
            closed: false,
            idLabels: ["tl1"],
            due: "2026-12-29T12:00:00.000Z",
            dueComplete: false,
          },
          { id: "c2", idList: "l1", name: "Closed Card", closed: true },
        ],
        checklists: [
          {
            id: "cl1",
            idCard: "c1",
            checkItems: [
              { name: "Test Enter key", state: "complete" },
              { name: "Test drag due chip", state: "incomplete" },
            ],
          },
        ],
      });

      const trRes = commitWorkspaceImport(core, { format: "auto", content: trelloJson });
      expect(trRes.detectedFormat).toBe("trello_json");
      expect(trRes.created.spaces).toBe(1);
      expect(trRes.created.labels).toBe(1);
      expect(trRes.created.items).toBe(1);
      expect(trRes.created.subtasks).toBe(2);
      expect(trRes.skipped).toBe(1);

      const boardSpace = core.listSpaces().find((s) => s.name === "Product Board");
      expect(boardSpace).toBeTruthy();
      if (boardSpace) {
        const boardItems = core.listItems({ spaceId: boardSpace.id, includeCompleted: true });
        expect(boardItems).toHaveLength(3);
      }

      // Undo Trello batch removes Space, Labels, Card, and Checklist Subtasks cleanly!
      core.undoBatch(trRes.batchId);
      expect(core.listSpaces().find((s) => s.name === "Product Board")).toBeUndefined();
    } finally {
      core.close();
    }
  });

  it("performs additive B4Work JSON v2 merge with topological sort, stripped externalRef, daily_log dedup, module gating, and agent block", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const sp = src.createSpace({ name: "ExportedSpace", template: "project" });
      const lbl = src.createLabel({ spaceId: sp.space.id, name: "Core", color: "#6366f1" });
      const parent = src.createItem({
        spaceId: sp.space.id,
        title: "Parent Task",
        labelIds: [lbl.id],
        externalRef: "github:owner/repo#42",
      });
      src.createItem({
        spaceId: sp.space.id,
        parentId: parent.id,
        title: "Child Subtask",
      });
      // Completed no-Space recurring item MUST NOT spawn a duplicate on import!
      const personalDone = src.createItem({
        spaceId: null,
        title: "Done Personal Habitual Task",
        scheduledFor: "2026-12-20",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      src.updateItem(personalDone.id, { completedAt: "2026-12-20T18:00:00.000Z" });
      src.upsertDailyLog({ dateKey: "2026-12-22", spaceId: null, contentMd: "Imported log" });
      src.createPage({ spaceId: sp.space.id, kind: "doc", title: "Spec Doc", contentMd: "Hello" });
      src.createHabit({ spaceId: null, title: "Walk" });

      const jsonStr = JSON.stringify(buildWorkspaceJsonExport(src));

      // Pre-populate a colliding daily log AND disable habits in dst!
      dst.upsertDailyLog({ dateKey: "2026-12-22", spaceId: null, contentMd: "Existing log" });
      dst.setModuleConfig("habits", { globalMode: "disabled" });

      // Agents MUST be forbidden from committing bulk imports!
      expect(() =>
        commitWorkspaceImport(
          dst,
          { format: "auto", content: jsonStr },
          { actor: { type: "agent", id: "bot" } },
        ),
      ).toThrow(B4WorkError);

      const merged = commitWorkspaceImport(dst, { format: "auto", content: jsonStr });
      expect(merged.detectedFormat).toBe("b4work_json");
      expect(merged.created.spaces).toBe(1);
      expect(merged.created.labels).toBe(1);
      expect(merged.created.pages).toBe(1); // Spec Doc imported; colliding daily_log skipped!
      expect(merged.created.habits).toBe(0); // habits disabled -> skipped!
      expect(merged.warnings.some((w) => w.includes("duplicate daily log"))).toBe(true);
      expect(merged.warnings.some((w) => w.includes("Habits is off"))).toBe(true);

      // externalRef stripped so connectors never collide, and completed personal item did not spawn a second copy!
      const allDstItems = dst.listItems({ includeCompleted: true });
      const importedParent = allDstItems.find((i) => i.title === "Parent Task");
      expect(importedParent?.externalRef).toBeNull();
      expect(importedParent?.source).toBe("user");
      // src had 2 items (1 completed + 1 already-spawned next occurrence); importing MUST NOT spawn a 3rd!
      expect(allDstItems.filter((i) => i.title === "Done Personal Habitual Task")).toHaveLength(2);
      expect(
        allDstItems.filter((i) => i.title === "Done Personal Habitual Task" && i.completedAt),
      ).toHaveLength(1);

      // Atomic Undo + Redo of entire multi-entity B4Work merge!
      dst.undoBatch(merged.batchId);
      expect(dst.listSpaces().find((s) => s.name === "ExportedSpace")).toBeUndefined();
      dst.redoBatch(merged.batchId);
      expect(dst.listSpaces().find((s) => s.name === "ExportedSpace")).toBeTruthy();
    } finally {
      src.close();
      dst.close();
    }
  });

  it("preserves full B4Work JSON v2 state (archivedAt, historical completedAt, repeatRule, fields, day-only dueAt, duplicate IDs) without silent corruption (Wave 12.5 MF iii)", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const sp = src.createSpace({ name: "FullFidelity", template: "project" });
      const archived = src.createItem({
        spaceId: sp.space.id,
        title: "Archived Old Task",
        scheduledFor: "2025-01-10",
      });
      src.updateItem(archived.id, { archivedAt: "2025-02-01T10:00:00.000Z" });

      const doneHistorical = src.createItem({
        spaceId: sp.space.id,
        title: "Historical Completed Space Item",
        dueAt: "2026-03-10T09:30:00.000Z",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      src.updateItem(doneHistorical.id, { completedAt: "2026-03-05T14:15:00.000Z" });

      const customFieldDef = src.createFieldDefinition({
        spaceId: sp.space.id,
        key: "estimate",
        label: "Estimate",
        type: "number",
      });
      const withFields = src.createItem({
        spaceId: sp.space.id,
        title: "With Custom Fields & Repeat",
        fields: { [customFieldDef.key]: 8 },
        repeatRule: { frequency: "daily", interval: 2, from: "completion" },
        dueAt: "2026-12-25T09:30:00.000Z",
      });

      const exported = buildWorkspaceJsonExport(src);
      // Inject a duplicate ID entry + an item with garbage completedAt to verify resilience
      const baseExportedItem = exported.items.find((i) => i.id === withFields.id);
      if (!baseExportedItem) throw new Error("Expected exported item");
      const dupCopy = {
        ...baseExportedItem,
        title: "Duplicate ID Sibling",
      };
      const badTsCopy = {
        ...baseExportedItem,
        id: "bad-ts-item-id",
        title: "Bad Timestamp Item",
        completedAt: "garbage-not-a-date",
      };
      exported.items.push(dupCopy, badTsCopy);

      const res = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: JSON.stringify(exported),
      });

      const importedSpace = dst.listSpaces().find((s) => s.name === "FullFidelity");
      expect(importedSpace).toBeTruthy();
      const allItems = dst.listItems({
        spaceId: importedSpace?.id,
        includeCompleted: true,
        includeArchived: true,
      });

      const impArchived = allItems.find((i) => i.title === "Archived Old Task");
      expect(impArchived?.archivedAt).toBe("2025-02-01T10:00:00.000Z");

      // Completed historical Space item preserves EXACT completedAt, canonical day-only dueAt, repeatRule, and spawns ZERO extras!
      const impDone = allItems.find(
        (i) => i.title === "Historical Completed Space Item" && i.completedAt !== null,
      );
      expect(impDone?.completedAt).toBe("2026-03-05T14:15:00.000Z");
      expect(impDone?.dueAt).toBe("2026-03-10T23:59:59.000Z");
      expect(impDone?.repeatRule?.frequency).toBe("weekly");

      // Custom fields + repeatRule + canonical day-only dueAt preserved!
      const impFields = allItems.find((i) => i.title === "With Custom Fields & Repeat");
      expect(impFields?.fields).toEqual({ estimate: 8 });
      expect(impFields?.repeatRule).toEqual({
        frequency: "daily",
        interval: 2,
        from: "completion",
      });
      expect(impFields?.dueAt).toBe("2026-12-25T23:59:59.000Z");

      // Duplicate ID item was NOT silently collapsed!
      expect(allItems.some((i) => i.title === "Duplicate ID Sibling")).toBe(true);

      // Garbage completedAt was rejected with a warning instead of stored raw!
      const impBadTs = allItems.find((i) => i.title === "Bad Timestamp Item");
      expect(impBadTs?.completedAt).toBeNull();
      expect(res.warnings.some((w) => w.includes("completedAt"))).toBe(true);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("handles CSV negated statuses, strict calendar dates, unclosed quotes, >20 labels, and disabled-module preview warnings (Wave 12.5 MF iv)", () => {
    // 1. Unclosed quote throws B4WorkError VALIDATION with row number
    expect(() => parseCsv('Title,Notes\n"Unclosed row,still going\nSecond,Row')).toThrow(
      B4WorkError,
    );
    try {
      parseCsv('Title,Notes\n"Unclosed quote');
    } catch (err) {
      expect(err).toBeInstanceOf(B4WorkError);
      expect((err as B4WorkError).code).toBe("VALIDATION");
      expect((err as B4WorkError).message).toContain("row 2");
    }

    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "CsvGuard", template: "project" });
      const manyLabels = Array.from({ length: 24 }, (_, idx) => `tag-${idx + 1}`).join(",");
      const csv = [
        "Title,Status,Due Date,Labels",
        'Open Incomplete,Incomplete,12/25/2026,"alpha"',
        'Open Not Done,Not done,2026-02-31,"alpha"',
        'Open Unresolved,Unresolved,2026-13-45,"alpha"',
        'Open Not Started,Not started,tomorrow at 5,"alpha"',
        'Open Unstarted,Unstarted,jan 15,"alpha"',
        'Open Inactive,Inactive,every day 9,"alpha"',
        `Too Many Labels,Todo,2026-12-31,"${manyLabels}"`,
        'Truly Done,Completed,2026-12-28,"alpha"',
      ].join("\n");

      const res = commitWorkspaceImport(core, {
        format: "generic_csv",
        content: csv,
        targetSpaceId: work.space.id,
      });

      const items = core.listItems({ spaceId: work.space.id, includeCompleted: true });
      const statusById = new Map(work.statuses.map((s) => [s.id, s.group]));

      // Negated statuses MUST stay open (todo or backlog — NEVER Done or In Progress!)
      for (const title of [
        "Open Incomplete",
        "Open Not Done",
        "Open Unresolved",
        "Open Not Started",
        "Open Unstarted",
        "Open Inactive",
      ]) {
        const it = items.find((x) => x.title === title);
        expect(it?.completedAt).toBeNull();
        expect(["todo", "backlog"]).toContain(statusById.get(it?.statusId ?? ""));
      }

      // Truly Done maps to done
      const doneIt = items.find((x) => x.title === "Truly Done");
      expect(doneIt?.completedAt).toBeTruthy();

      // TZ-safe MM/DD/YYYY parses to exact 2026-12-25, while invalid/NLP dates stay null with warnings!
      expect(items.find((x) => x.title === "Open Incomplete")?.dueAt).toBe(
        "2026-12-25T23:59:59.000Z",
      );
      expect(items.find((x) => x.title === "Open Not Done")?.dueAt).toBeNull();
      expect(items.find((x) => x.title === "Open Unresolved")?.dueAt).toBeNull();
      expect(items.find((x) => x.title === "Open Not Started")?.dueAt).toBeNull();
      expect(items.find((x) => x.title === "Open Unstarted")?.dueAt).toBeNull();
      expect(items.find((x) => x.title === "Open Inactive")?.dueAt).toBeNull();
      expect(res.warnings.some((w) => w.includes("2026-02-31"))).toBe(true);
      expect(res.warnings.some((w) => w.includes("tomorrow at 5"))).toBe(true);

      // >20 labels truncated with warning
      const manyIt = items.find((x) => x.title === "Too Many Labels");
      expect(manyIt?.labelIds).toHaveLength(20);
      expect(res.warnings.some((w) => w.includes("to 20 maximum"))).toBe(true);

      // Preview accurately reports skipped Pages/Habits when those modules are disabled!
      core.setModuleConfig("pages", { globalMode: "disabled" });
      core.setModuleConfig("habits", { globalMode: "disabled" });
      const sampleExport = JSON.stringify({
        version: 2,
        spaces: [],
        labels: [],
        items: [],
        pages: [{ title: "Doc", contentMd: "Body" }],
        habits: [{ habit: { title: "Run" }, entries: [] }],
      });
      const preview = previewWorkspaceImport(core, {
        format: "b4work_json",
        content: sampleExport,
      });
      expect(preview.counts.pages).toBe(0);
      expect(preview.counts.habits).toBe(0);
      expect(preview.warnings.some((w) => w.includes("Pages is off"))).toBe(true);
      expect(preview.warnings.some((w) => w.includes("Habits is off"))).toBe(true);
    } finally {
      core.close();
    }
  });

  it("keeps ambiguous/underscored/hyphenated open statuses open, rejects malformed ISO datetimes, preserves Canceled with completedAt, and remaps blockedByIds (Wave 12.5b + 13A)", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const sp = core.createSpace({ name: "StatusHardening", template: "project" });
      const csv = [
        "Title,Status,Due Date",
        "Under Not Done,not_done,2026-12-25T25:00:00Z",
        "Hyphen Not Done,Not-done,2026-12-25Tgarbage",
        "Under Not Started,NOT_STARTED,",
        "Hyphen Unresolved,Un-resolved,",
        "Almost Done Item,Almost done,",
        "Partial Item,Partially complete,",
        "Zero Percent,0% complete,",
        "Never Done,Never done,",
        "Waiting Resolve,Waiting to be resolved,",
      ].join("\n");
      const csvRes = commitWorkspaceImport(core, {
        format: "generic_csv",
        content: csv,
        targetSpaceId: sp.space.id,
      });
      const statusGroupById = new Map(sp.statuses.map((s) => [s.id, s.group]));
      const items = core.listItems({ spaceId: sp.space.id, includeCompleted: true });
      for (const it of items) {
        expect(it.completedAt).toBeNull();
        expect(["todo", "backlog"]).toContain(statusGroupById.get(it.statusId ?? ""));
      }
      expect(items.find((i) => i.title === "Under Not Done")?.dueAt).toBeNull();
      expect(items.find((i) => i.title === "Hyphen Not Done")?.dueAt).toBeNull();
      expect(csvRes.warnings.some((w) => w.includes("2026-12-25T25:00:00Z"))).toBe(true);
      expect(csvRes.warnings.some((w) => w.includes("2026-12-25Tgarbage"))).toBe(true);

      // Trello "To Be Done" and "Need to be completed" lists MUST stay open!
      const trello = JSON.stringify({
        name: "Trello Open Lists",
        lists: [
          { id: "l1", name: "To Be Done", closed: false },
          { id: "l2", name: "Need to be completed", closed: false },
        ],
        cards: [
          { id: "c1", idList: "l1", name: "Card One", closed: false },
          { id: "c2", idList: "l2", name: "Card Two", closed: false },
        ],
      });
      commitWorkspaceImport(core, { format: "trello_json", content: trello });
      const trelloSp = core.listSpaces().find((s) => s.name === "Trello Open Lists");
      expect(trelloSp).toBeTruthy();
      const trelloItems = core.listItems({ spaceId: trelloSp?.id, includeCompleted: true });
      expect(trelloItems.every((i) => i.completedAt === null)).toBe(true);

      // B4Work JSON v2: Canceled status never persists completedAt (even if present in a legacy export) AND blockedByIds remap + undo/redo!
      const src = new B4WorkCore(":memory:");
      const dst = new B4WorkCore(":memory:");
      try {
        const s1 = src.createSpace({ name: "DepExport", template: "project" });
        const canceledSt = s1.statuses.find((st) => st.group === "canceled");
        if (!canceledSt) throw new Error("Expected canceled status");
        const cancItem = src.createItem({
          spaceId: s1.space.id,
          title: "Canceled With Timestamp",
          statusId: canceledSt.id,
        });
        const updatedCanc = src.updateItem(cancItem.id, {
          statusId: canceledSt.id,
          completedAt: "2026-04-01T10:00:00.000Z",
        });
        expect(updatedCanc.statusId).toBe(canceledSt.id);
        expect(updatedCanc.completedAt).toBeNull();
        const prereq = src.createItem({ spaceId: s1.space.id, title: "Prereq Task" });
        src.createItem({
          spaceId: s1.space.id,
          title: "Dependent Task",
          blockedByIds: [prereq.id],
        });

        const exportedObj = buildWorkspaceJsonExport(src);
        const exportedCanc = exportedObj.items.find((i) => i.title === "Canceled With Timestamp");
        if (exportedCanc) {
          exportedCanc.completedAt = "2026-04-01T10:00:00.000Z";
        }
        const exported = JSON.stringify(exportedObj);
        const imp = commitWorkspaceImport(dst, { format: "b4work_json", content: exported });
        const dstSp = dst.listSpaces().find((s) => s.name === "DepExport");
        if (!dstSp) throw new Error("Expected imported space");
        const dstStatuses = new Map(dst.listStatuses(dstSp.id).map((s) => [s.id, s.group]));
        const dstItems = dst.listItems({ spaceId: dstSp.id, includeCompleted: true });
        const impCanc = dstItems.find((i) => i.title === "Canceled With Timestamp");
        expect(dstStatuses.get(impCanc?.statusId ?? "")).toBe("canceled");
        expect(impCanc?.completedAt).toBeNull();

        const impPrereq = dstItems.find((i) => i.title === "Prereq Task");
        const impDep = dstItems.find((i) => i.title === "Dependent Task");
        expect(impPrereq).toBeTruthy();
        expect(impDep?.blockedByIds).toEqual([impPrereq?.id]);

        dst.undoBatch(imp.batchId);
        expect(dst.listSpaces().find((s) => s.name === "DepExport")).toBeUndefined();
        dst.redoBatch(imp.batchId);
        const redoneDep = dst
          .listItems({ includeCompleted: true })
          .find((i) => i.title === "Dependent Task");
        const redonePrereq = dst
          .listItems({ includeCompleted: true })
          .find((i) => i.title === "Prereq Task");
        expect(redoneDep?.blockedByIds).toEqual([redonePrereq?.id]);
      } finally {
        src.close();
        dst.close();
      }
    } finally {
      core.close();
    }
  });

  it("Wave 13.5 (SF-3, SF-4, SF-5): accepts valid ISO/SQL datetime variants, warns on bad completed_at, anchors canceled/done, and restores Space templates & savedViews with remapped label IDs", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const sp = core.createSpace({ name: "Wave135Import", template: "project" });
      const csv = [
        "Title,Status,Due Date,Completed At",
        "NoTZ,Todo,2026-12-25T10:00:00,",
        "NoSec,Todo,2026-12-25T10:00,",
        "NoSecZ,Todo,2026-12-25T10:00Z,",
        "CompactOff,Todo,2026-12-25T10:00:00+0000,",
        "NanoFrac,Todo,2026-12-25T10:00:00.1234567Z,",
        "SqlMs,Todo,2026-12-25 10:00:00.123,",
        "SqlUtc,Todo,2026-12-25 10:00:00 UTC,",
        "SqlOff,Todo,2026-12-25 10:00:00+00:00,",
        "BadComp,Todo,,not-a-date",
        "CancelList,Cancel subscriptions,,",
        "DupList,Duplicate keys to fix,,",
        "DropList,Dropped calls bug,,",
        "ZeroPct,Complete (0%),,",
        "AlmostParen,Done (almost),,",
        "QuestionDone,Done?,,",
        "EmojiDone,✅ Done,,",
        "BangDone,Done!,,",
      ].join("\n");

      const res = commitWorkspaceImport(core, {
        format: "generic_csv",
        content: csv,
        targetSpaceId: sp.space.id,
      });
      const items = core.listItems({ spaceId: sp.space.id, includeCompleted: true });
      const groupById = new Map(sp.statuses.map((s) => [s.id, s.group]));

      for (const t of [
        "NoTZ",
        "NoSec",
        "NoSecZ",
        "CompactOff",
        "NanoFrac",
        "SqlMs",
        "SqlUtc",
        "SqlOff",
      ]) {
        const it = items.find((x) => x.title === t);
        expect(it?.dueAt).toBe("2026-12-25T23:59:59.000Z");
      }

      // Unparseable completed_at MUST warn and stay open!
      expect(res.warnings.some((w) => w.includes("not-a-date"))).toBe(true);
      expect(items.find((x) => x.title === "BadComp")?.completedAt).toBeNull();

      // Open list names stay open (NOT canceled/done)
      for (const t of [
        "CancelList",
        "DupList",
        "DropList",
        "ZeroPct",
        "AlmostParen",
        "QuestionDone",
      ]) {
        const it = items.find((x) => x.title === t);
        expect(it?.completedAt).toBeNull();
        expect(["todo", "backlog"]).toContain(groupById.get(it?.statusId ?? ""));
      }

      // "✅ Done" and "Done!" map to done
      expect(items.find((x) => x.title === "EmojiDone")?.completedAt).toBeTruthy();
      expect(items.find((x) => x.title === "BangDone")?.completedAt).toBeTruthy();

      // SF-5: B4Work JSON export -> import restores Space itemTemplates & savedViews with remapped label IDs!
      const src = new B4WorkCore(":memory:");
      const dst = new B4WorkCore(":memory:");
      try {
        const s1 = src.createSpace({ name: "TemplateSpace", template: "project" });
        const lbl = src.createLabel({ spaceId: s1.space.id, name: "Release", color: "#10b981" });
        src.createSpaceItemTemplate({
          spaceId: s1.space.id,
          name: "Launch Checklist",
          title: "Launch v1",
          priority: "high",
          labelIds: [lbl.id],
          subtasks: ["Verify", "Deploy"],
        });
        src.updateSpace(s1.space.id, {
          settings: {
            ...src.getSpace(s1.space.id)?.settings,
            savedViews: [
              {
                id: "sv-1",
                name: "Release View",
                filterText: "",
                statusFilter: "all",
                priorityFilter: "all",
                waitingFilter: "all",
                labelFilter: lbl.id,
                sortKey: "status",
                sortAsc: true,
              },
            ],
          },
        });

        const exported = JSON.stringify(buildWorkspaceJsonExport(src));
        commitWorkspaceImport(dst, { format: "b4work_json", content: exported });
        const dstSp = dst.listSpaces().find((s) => s.name === "TemplateSpace");
        if (!dstSp) throw new Error("Expected imported TemplateSpace");
        const dstLbl = dst.listLabels({ spaceId: dstSp.id }).find((l) => l.name === "Release");
        if (!dstLbl) throw new Error("Expected imported Release label");
        expect(dstLbl.id).not.toBe(lbl.id);

        const tpls = dst.listSpaceItemTemplates(dstSp.id);
        expect(tpls).toHaveLength(1);
        expect(tpls[0]?.name).toBe("Launch Checklist");
        expect(tpls[0]?.labelIds).toEqual([dstLbl.id]);
        expect(tpls[0]?.subtasks).toEqual(["Verify", "Deploy"]);

        const views = readSavedViews(dstSp.settings);
        expect(views).toHaveLength(1);
        expect(views[0]?.name).toBe("Release View");
        expect(views[0]?.labelIds).toEqual([dstLbl.id]);
      } finally {
        src.close();
        dst.close();
      }

      // Wave 14A + Opus v0.6 polish: single-digit hour SQL dates, leading `!Done`, remapped savedViews.statusFilter,
      // and B4Work JSON v2 itemComments export/import + Undo/Redo!
      const polishCsv = [
        "Title,Status,Due Date",
        "SingleHour,Todo,2026-12-25 9:00",
        "DoubleSpace,Todo,2026-12-25  09:00",
        "LeadingBang,!Done,",
      ].join("\n");
      commitWorkspaceImport(core, {
        format: "generic_csv",
        content: polishCsv,
        targetSpaceId: sp.space.id,
      });
      const polishItems = core.listItems({ spaceId: sp.space.id, includeCompleted: true });
      expect(polishItems.find((i) => i.title === "SingleHour")?.dueAt).toBe(
        "2026-12-25T23:59:59.000Z",
      );
      expect(polishItems.find((i) => i.title === "DoubleSpace")?.dueAt).toBe(
        "2026-12-25T23:59:59.000Z",
      );
      expect(polishItems.find((i) => i.title === "LeadingBang")?.completedAt).toBeNull();

      const cSrc = new B4WorkCore(":memory:");
      const cDst = new B4WorkCore(":memory:");
      try {
        const s1 = cSrc.createSpace({ name: "ThreadExport", template: "project" });
        const inProg = s1.statuses.find((st) => st.group === "in_progress");
        if (!inProg) throw new Error("Expected in_progress status");
        cSrc.updateSpace(s1.space.id, {
          settings: {
            savedViews: [
              {
                id: "sv-st",
                name: "In Progress Only",
                filterText: "",
                statusFilter: inProg.id,
                priorityFilter: "all",
                waitingFilter: "all",
                labelFilter: "all",
                sortKey: "status",
                sortAsc: true,
              },
            ],
          },
        });
        const it = cSrc.createItem({ spaceId: s1.space.id, title: "Threaded Task" });
        cSrc.createItemComment({ itemId: it.id, body: "Historical note", kind: "note" });

        const exported = JSON.stringify(buildWorkspaceJsonExport(cSrc));
        const imp = commitWorkspaceImport(cDst, { format: "b4work_json", content: exported });
        expect(imp.created.comments).toBe(1);
        const dstSp = cDst.listSpaces().find((s) => s.name === "ThreadExport");
        if (!dstSp) throw new Error("Expected ThreadExport");
        const dstInProg = cDst.listStatuses(dstSp.id).find((s) => s.group === "in_progress");
        expect(readSavedViews(dstSp.settings)[0]?.statusIds).toEqual([dstInProg?.id]);
        const dstIt = cDst.listItems({ spaceId: dstSp.id })[0];
        expect(dstIt && cDst.listItemComments(dstIt.id)[0]?.body).toBe("Historical note");

        // Undo & Redo batch preserve comments cleanly!
        cDst.undoBatch(imp.batchId);
        expect(cDst.listSpaces().find((s) => s.name === "ThreadExport")).toBeUndefined();
        cDst.redoBatch(imp.batchId);
        const redoneSp = cDst.listSpaces().find((s) => s.name === "ThreadExport");
        const redoneIt = redoneSp ? cDst.listItems({ spaceId: redoneSp.id })[0] : undefined;
        expect(redoneIt && cDst.listItemComments(redoneIt.id)[0]?.body).toBe("Historical note");
      } finally {
        cSrc.close();
        cDst.close();
      }
    } finally {
      core.close();
    }
  });

  it("Wave 19C: lossless B4Work JSON v2 round-trip imports fieldDefinitions, cycles + cycleId, habit entries, and completed focus sessions with preview parity and 1-batch Undo/Redo", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    const gatedDst = new B4WorkCore(":memory:");
    try {
      const sp = src.createSpace({ name: "Lossless Lab", template: "project" });
      const lifeSp = src.createSpace({ name: "Lossless Life", template: "life_area" });
      src.createFieldDefinition({
        spaceId: sp.space.id,
        key: "effort",
        label: "Effort",
        type: "select",
        options: ["S", "M", "L"],
      });
      src.createFieldDefinition({
        spaceId: sp.space.id,
        key: "estimate_hrs",
        label: "Estimate (hrs)",
        type: "number",
      });
      const cyc = src.createCycle({
        spaceId: sp.space.id,
        name: "Sprint 12",
        startDate: "2026-12-01",
        endDate: "2026-12-14",
        status: "active",
      });
      const item = src.createItem({
        spaceId: sp.space.id,
        title: "Ship lossless export",
        cycleId: cyc.id,
        fields: { effort: "M", estimate_hrs: 4 },
      });

      const hab = src.createHabit({
        spaceId: lifeSp.space.id,
        title: "Daily Stretch",
        targetPerWeek: 3,
      });
      for (const dateKey of [
        "2026-12-07",
        "2026-12-09",
        "2026-12-11",
        "2026-12-14",
        "2026-12-16",
        "2026-12-18",
      ]) {
        src.logHabit({ habitId: hab.id, dateKey, completed: true });
      }
      src.updateHabit(hab.id, { targetPerWeek: 5 });
      src.logHabit({
        habitId: hab.id,
        dateKey: "2026-12-20",
        completed: true,
        note: "15m hips",
      });
      src.logHabit({
        habitId: hab.id,
        dateKey: "2026-12-21",
        completed: true,
        note: "20m back",
      });

      src.logManualFocusSession({
        spaceId: sp.space.id,
        itemId: item.id,
        dateKey: "2026-12-21",
        actualMinutes: 45,
        label: "Importer deep dive",
        note: "Clean round-trip",
      });
      // Active running session must be skipped cleanly with a warning on import!
      src.startFocusSession({ itemId: item.id, plannedMinutes: 25, label: "Live Timer" });

      const exportedJson = JSON.stringify(buildWorkspaceJsonExport(src));

      // Dry-run preview must match commit counts exactly!
      const preview = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(preview.counts.fieldDefinitions).toBe(2);
      expect(preview.counts.cycles).toBe(1);
      expect(preview.counts.habitEntries).toBe(8);
      expect(preview.counts.focusSessions).toBe(1);
      expect(preview.warnings.some((w) => /running/i.test(w))).toBe(true);

      const res = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(res.created.fieldDefinitions).toBe(2);
      expect(res.created.cycles).toBe(1);
      expect(res.created.habitEntries).toBe(8);
      expect(res.created.focusSessions).toBe(1);

      const dstSp = dst.listSpaces().find((s) => s.name === "Lossless Lab");
      expect(dstSp).toBeTruthy();
      const dstFields = dst.listFieldDefinitions(dstSp?.id ?? "");
      expect(dstFields.map((f) => f.key)).toEqual(["effort", "estimate_hrs"]);
      const dstCycles = dst.listCyclesWithProgress(dstSp?.id ?? "");
      expect(dstCycles).toHaveLength(1);
      expect(dstCycles[0]?.cycle.name).toBe("Sprint 12");
      const dstItems = dst.listItems({ spaceId: dstSp?.id });
      expect(dstItems[0]?.cycleId).toBe(dstCycles[0]?.cycle.id);
      expect(dstItems[0]?.fields).toEqual({ effort: "M", estimate_hrs: 4 });

      const dstLifeSp = dst.listSpaces().find((s) => s.name === "Lossless Life");
      const dstHab = dst
        .listHabits({ dateKey: "2026-12-21", spaceId: dstLifeSp?.id })
        .find((h) => h.habit.title === "Daily Stretch");
      expect(dstHab?.totalCompletions).toBe(8);
      expect(dstHab?.weeksInARow).toBe(2);
      expect(dstHab?.habit.targetPerWeek).toBe(5);
      expect(dstHab?.habit.targetHistory).toEqual([
        { fromWeek: null, targetPerWeek: 3 },
        { fromWeek: "2026-12-21", targetPerWeek: 5 },
      ]);
      expect(dstHab?.recentDays.find((d) => d.dateKey === "2026-12-21")?.note).toBe("20m back");

      const dstFocus = dst.listFocusSessions({ dateKey: "2026-12-21" });
      expect(dstFocus).toHaveLength(1);
      expect(dstFocus[0]?.label).toBe("Importer deep dive");
      expect(dstFocus[0]?.actualMinutes).toBe(45);
      expect(dstFocus[0]?.itemId).toBe(dstItems[0]?.id);

      // Atomic 1-batch Undo reverts ALL v2 entities cleanly, and Redo restores them!
      dst.undoBatch(res.batchId);
      expect(dst.listSpaces().find((s) => s.name === "Lossless Lab")).toBeUndefined();
      expect(dst.listFocusSessions({ dateKey: "2026-12-21" })).toHaveLength(0);

      dst.redoBatch(res.batchId);
      const redoneSp = dst.listSpaces().find((s) => s.name === "Lossless Lab");
      const redoneLifeSp = dst.listSpaces().find((s) => s.name === "Lossless Life");
      expect(redoneSp).toBeTruthy();
      expect(dst.listFieldDefinitions(redoneSp?.id ?? "")).toHaveLength(2);
      expect(dst.listCyclesWithProgress(redoneSp?.id ?? "")).toHaveLength(1);
      expect(
        dst
          .listHabits({ dateKey: "2026-12-21", spaceId: redoneLifeSp?.id })
          .find((h) => h.habit.title === "Daily Stretch"),
      ).toMatchObject({
        totalCompletions: 8,
        weeksInARow: 2,
        habit: {
          targetPerWeek: 5,
          targetHistory: [
            { fromWeek: null, targetPerWeek: 3 },
            { fromWeek: "2026-12-21", targetPerWeek: 5 },
          ],
        },
      });
      expect(dst.listFocusSessions({ dateKey: "2026-12-21" })).toHaveLength(1);

      // Disabled-module gating: skips fieldDefinitions, cycles, habits & focus gracefully!
      gatedDst.setModuleConfig("custom_fields", { globalMode: "disabled" });
      gatedDst.setModuleConfig("cycles", { globalMode: "disabled" });
      gatedDst.setModuleConfig("habits", { globalMode: "disabled" });
      gatedDst.setModuleConfig("today", { globalMode: "disabled" });
      const gatedRes = commitWorkspaceImport(gatedDst, {
        format: "b4work_json",
        content: exportedJson,
      });
      expect(gatedRes.created.fieldDefinitions ?? 0).toBe(0);
      expect(gatedRes.created.cycles ?? 0).toBe(0);
      expect(gatedRes.created.habits).toBe(0);
      expect(gatedRes.created.habitEntries ?? 0).toBe(0);
      expect(gatedRes.created.focusSessions ?? 0).toBe(0);
      expect(gatedRes.created.items).toBe(1);

      // per_space `habits` & `pages` mode skips global habits/pages cleanly without throwing MODULE_DISABLED!
      const globalSrc = new B4WorkCore(":memory:");
      const perSpaceDst = new B4WorkCore(":memory:");
      try {
        const gh = globalSrc.createHabit({ spaceId: null, title: "Global Stretch" });
        globalSrc.logHabit({ habitId: gh.id, dateKey: "2026-12-21", completed: true, note: "ok" });
        globalSrc.createPage({ spaceId: null, title: "Global Memo", contentMd: "hello" });
        const globalJson = JSON.stringify(buildWorkspaceJsonExport(globalSrc));
        perSpaceDst.setModuleConfig("habits", { globalMode: "per_space" });
        perSpaceDst.setModuleConfig("pages", { globalMode: "per_space" });
        const psPrev = previewWorkspaceImport(perSpaceDst, {
          format: "b4work_json",
          content: globalJson,
        });
        expect(psPrev.counts.habits).toBe(0);
        expect(psPrev.counts.pages).toBe(0);
        const psCommit = commitWorkspaceImport(perSpaceDst, {
          format: "b4work_json",
          content: globalJson,
        });
        expect(psCommit.created.habits).toBe(0);
        expect(psCommit.created.habitEntries ?? 0).toBe(0);
        expect(psCommit.created.pages).toBe(0);
      } finally {
        globalSrc.close();
        perSpaceDst.close();
      }
    } finally {
      src.close();
      dst.close();
      gatedDst.close();
    }
  });

  it("Wave 19.5 (v1.2.0 Backend MF-4): JSON v2 preview/commit parity under per_space, template defaults, duplicate cycles/daily logs & FieldKeySchema normalization", () => {
    const dst = new B4WorkCore(":memory:");
    const psDst = new B4WorkCore(":memory:");
    try {
      // Case A: Template defaults (`project` has cycles + custom_fields enabled, habits disabled;
      // `life_area` has habits enabled, cycles + custom_fields disabled) + deduped cycles/daily logs + FieldKeySchema normalization
      dst.setModuleConfig("pages", { globalMode: "enabled" });
      dst.setModuleConfig("habits", { globalMode: "enabled" });
      dst.setModuleConfig("cycles", { globalMode: "enabled" });
      dst.setModuleConfig("custom_fields", { globalMode: "enabled" });

      const payload = JSON.stringify({
        version: 2,
        exportedAt: "2026-12-22T00:00:00.000Z",
        spaces: [
          {
            id: "sp-life",
            name: "Parity Life",
            slug: "parity-life",
            template: "life_area",
            color: "#10b981",
            statuses: [],
          },
          {
            id: "sp-proj",
            name: "Parity Project",
            slug: "parity-project",
            template: "project",
            color: "#6366f1",
            statuses: [],
            fieldDefinitions: [
              { key: "Story Points (Q1)!", label: "Story Points", type: "number" },
              { key: "123-lead", label: "Leading Digits", type: "text" },
            ],
          },
        ],
        cycles: [
          {
            id: "c1",
            spaceId: "sp-life",
            name: "Week 1",
            startDate: "2026-12-21",
            endDate: "2026-12-27",
          },
          {
            id: "c2",
            spaceId: "sp-life",
            name: "Week 1",
            startDate: "2026-12-21",
            endDate: "2026-12-27",
          },
          {
            id: "c3",
            spaceId: "sp-proj",
            name: "Sprint A",
            startDate: "2026-12-21",
            endDate: "2026-12-28",
          },
          {
            id: "c4",
            spaceId: "sp-proj",
            name: "Sprint A",
            startDate: "2026-12-21",
            endDate: "2026-12-28",
          },
        ],
        items: [
          {
            id: "it-1",
            spaceId: "sp-proj",
            title: "Task with dirty keys",
            fields: { "Story Points (Q1)!": 5, "123-lead": "ok" },
          },
        ],
        pages: [
          {
            id: "p-d1",
            spaceId: "sp-proj",
            kind: "daily_log",
            dateKey: "2026-12-22",
            title: "Log 1",
            contentMd: "A",
          },
          {
            id: "p-d2",
            spaceId: "sp-proj",
            kind: "daily_log",
            dateKey: "2026-12-22",
            title: "Log 2",
            contentMd: "B",
          },
        ],
        habits: [
          {
            id: "h-p",
            spaceId: "sp-proj",
            title: "Project Habit Disabled",
            entries: [{ dateKey: "2026-12-22", completed: true, note: "Skipped" }],
          },
          {
            id: "h-l",
            spaceId: "sp-life",
            title: "Life Habit Enabled",
            entries: [{ dateKey: "2026-12-22", completed: true, note: "Great" }],
          },
        ],
      });

      const preview = previewWorkspaceImport(dst, { format: "b4work_json", content: payload });
      const commit = commitWorkspaceImport(dst, { format: "b4work_json", content: payload });

      expect(preview.counts.spacesToCreate).toBe(commit.created.spaces);
      expect(preview.counts.fieldDefinitions).toBe(commit.created.fieldDefinitions);
      expect(preview.counts.cycles).toBe(commit.created.cycles);
      expect(preview.counts.pages).toBe(commit.created.pages);
      expect(preview.counts.habits).toBe(commit.created.habits);
      expect(preview.counts.habitEntries).toBe(commit.created.habitEntries);
      expect(commit.created.cycles).toBe(1);
      expect(commit.created.pages).toBe(1);
      expect(commit.created.habits).toBe(1);
      expect(commit.created.habitEntries).toBe(1);
      expect(commit.created.fieldDefinitions).toBe(2);

      const projSpace = dst.listSpaces().find((s) => s.name === "Parity Project");
      const defs = dst.listFieldDefinitions(projSpace?.id ?? "");
      expect(defs.map((d) => d.key)).toEqual(["story_points_q1", "f_123_lead"]);
      expect(dst.listItems({ spaceId: projSpace?.id })[0]?.fields).toEqual({
        story_points_q1: 5,
        f_123_lead: "ok",
      });

      // Case B: per_space globalMode on pages, habits, cycles & custom_fields -> exact 0===0 parity for new Spaces
      psDst.setModuleConfig("pages", { globalMode: "per_space" });
      psDst.setModuleConfig("habits", { globalMode: "per_space" });
      psDst.setModuleConfig("cycles", { globalMode: "per_space" });
      psDst.setModuleConfig("custom_fields", { globalMode: "per_space" });
      const psPrev = previewWorkspaceImport(psDst, { format: "b4work_json", content: payload });
      const psCommit = commitWorkspaceImport(psDst, { format: "b4work_json", content: payload });
      expect(psPrev.counts.cycles ?? 0).toBe(psCommit.created.cycles ?? 0);
      expect(psPrev.counts.fieldDefinitions ?? 0).toBe(psCommit.created.fieldDefinitions ?? 0);
      expect(psPrev.counts.pages).toBe(psCommit.created.pages);
      expect(psPrev.counts.habits).toBe(psCommit.created.habits);
      expect(psPrev.counts.habitEntries ?? 0).toBe(psCommit.created.habitEntries ?? 0);
      expect(psCommit.created.cycles ?? 0).toBe(0);
      expect(psCommit.created.pages).toBe(0);
      expect(psCommit.created.habits).toBe(0);

      // Case C (NEW-SF-2): Colliding dirty field keys disambiguate (_2) and remap item.fields; re-import into existing Space matches labelsToCreate === 0!
      const collideDst = new B4WorkCore(":memory:");
      try {
        const colSp = collideDst.createSpace({ name: "Collide Space", template: "project" });
        collideDst.createLabel({ spaceId: colSp.space.id, name: "Bug", color: "#ef4444" });
        const collidePayload = JSON.stringify({
          version: 2,
          exportedAt: "2026-12-22T00:00:00.000Z",
          spaces: [
            {
              id: "sp-c",
              name: "Collide Space",
              slug: colSp.space.slug,
              template: "project",
              color: "#6366f1",
              statuses: [],
              fieldDefinitions: [
                { key: "Story Points (Q1)!", label: "Points A", type: "number" },
                { key: "Story Points (Q1)?", label: "Points B", type: "number" },
              ],
            },
          ],
          labels: [{ id: "l-bug", spaceId: "sp-c", name: "Bug", color: "#ef4444" }],
          items: [
            {
              id: "it-c",
              spaceId: "sp-c",
              title: "Colliding item",
              labelIds: ["l-bug"],
              fields: { "Story Points (Q1)!": 5, "Story Points (Q1)?": 99 },
            },
          ],
        });
        const colPrev = previewWorkspaceImport(collideDst, {
          format: "b4work_json",
          content: collidePayload,
        });
        const colCommit = commitWorkspaceImport(collideDst, {
          format: "b4work_json",
          content: collidePayload,
        });
        expect(colPrev.counts.labelsToCreate).toBe(0);
        expect(colCommit.created.labels).toBe(0);
        expect(collideDst.listFieldDefinitions(colSp.space.id).map((d) => d.key)).toEqual([
          "story_points_q1",
          "story_points_q1_2",
        ]);
        expect(collideDst.listItems({ spaceId: colSp.space.id })[0]?.fields).toEqual({
          story_points_q1: 5,
          story_points_q1_2: 99,
        });
      } finally {
        collideDst.close();
      }
    } finally {
      dst.close();
      psDst.close();
    }
  });

  it("keeps what a saved view filters by, and says what it couldn't find", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    try {
      const { space, statuses } = src.createSpace({ name: "Garden", template: "project" });
      const open = statuses.filter((st) => st.group === "todo" || st.group === "in_progress");
      const spring = src.createLabel({ spaceId: space.id, name: "Spring" });
      const tools = src.createLabel({ spaceId: null, name: "Tools" });
      const view = {
        id: "view-1",
        name: "Now",
        filterText: "",
        statusIds: open.map((st) => st.id),
        priorities: ["high", "urgent"],
        waitingOn: ["me", "none"],
        labelIds: [spring.id, tools.id],
        cycleIds: [],
        dueWindow: "overdue",
        blockedState: "unblocked",
        showCompleted: false,
        sortKey: "dueAt",
        sortAsc: false,
      };
      const lost = { ...view, id: "view-2", name: "Lost", labelIds: ["deleted-label"] };
      src.updateSpace(space.id, { settings: { savedViews: [view, lost] } });

      const rawPayload = JSON.stringify(buildWorkspaceJsonExport(src)).replace(
        '"savedViews":[',
        '"savedViews":[{"name":"No id"},',
      );
      const preview = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: rawPayload,
      });
      expect(preview.warnings).toEqual([
        'Skipped invalid saved view in Space "Garden".',
        'The view "Lost" in Space "Garden" no longer filters by a status, label, list, or cycle that wasn\'t found.',
      ]);

      const { warnings } = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: rawPayload,
      });

      const imported = dst.listSpaces().find((s) => s.name === "Garden");
      if (!imported) throw new Error("Expected the Space to be imported");
      const labelIds = ["Spring", "Tools"].map(
        (name) => dst.listLabels().find((l) => l.name === name)?.id,
      );
      const statusIds = open.map(
        (st) => dst.listStatuses(imported.id).find((other) => other.name === st.name)?.id,
      );
      const { dueWindow: _legacyDue, ...viewBase } = view;
      const upgradedDefaults = {
        statusGroups: [],
        noLabel: false,
        listIds: [],
        planned: [],
        dueWindows: ["overdue"],
        estimates: [],
        createdWindow: "any",
        updatedWindow: "any",
        completedWindow: "any",
      };
      expect(readSavedViews(imported.settings)).toEqual([
        { ...viewBase, ...upgradedDefaults, statusIds, labelIds },
        { ...viewBase, ...upgradedDefaults, id: "view-2", name: "Lost", statusIds, labelIds: [] },
      ]);
      expect(warnings).toEqual([
        'Skipped invalid saved view in Space "Garden".',
        'The view "Lost" in Space "Garden" no longer filters by a status, label, list, or cycle that wasn\'t found.',
      ]);
    } finally {
      src.close();
      dst.close();
    }
  });

  it("preserves item statuses and never silently reopens Canceled items when importing B4Work JSON into a chosen Space or No Space", () => {
    const src = new B4WorkCore(":memory:");
    const dstWithCancel = new B4WorkCore(":memory:");
    const dstWithoutCancel = new B4WorkCore(":memory:");
    const dstNoSpace = new B4WorkCore(":memory:");
    try {
      const srcSp = src.createSpace({ name: "Engineering", template: "project" });
      const qaStatus = src.createStatus({
        spaceId: srcSp.space.id,
        group: "in_progress",
        name: "QA",
        color: "#06b6d4",
      });
      const srcStatuses = src.listStatuses(srcSp.space.id);
      const backlog = srcStatuses.find((s) => s.group === "backlog");
      const inProgress = srcStatuses.find((s) => s.group === "in_progress" && s.name !== "QA");
      const done = srcStatuses.find((s) => s.group === "done");
      const canceled = srcStatuses.find((s) => s.group === "canceled");
      if (!backlog || !inProgress || !done || !canceled) {
        throw new Error("Expected standard project statuses");
      }

      src.createItem({ spaceId: srcSp.space.id, title: "Backlog item", statusId: backlog.id });
      src.createItem({ spaceId: srcSp.space.id, title: "Active item", statusId: inProgress.id });
      src.createItem({ spaceId: srcSp.space.id, title: "QA item", statusId: qaStatus.id });
      const doneItem = src.createItem({
        spaceId: srcSp.space.id,
        title: "Done item",
        statusId: done.id,
      });
      src.updateItem(doneItem.id, { completedAt: "2026-12-20T12:00:00.000Z" });
      src.createItem({ spaceId: srcSp.space.id, title: "Canceled item", statusId: canceled.id });

      const payload = JSON.stringify(buildWorkspaceJsonExport(src));

      // A. Importing into an explicit target Space that has matching statuses (including custom QA + Canceled)
      const targetSp = dstWithCancel.createSpace({ name: "Target Project", template: "project" });
      dstWithCancel.createStatus({
        spaceId: targetSp.space.id,
        group: "in_progress",
        name: "QA",
        color: "#06b6d4",
      });
      const prevA = previewWorkspaceImport(dstWithCancel, {
        format: "b4work_json",
        content: payload,
        targetSpaceId: targetSp.space.id,
      });
      expect(prevA.sampleItems.find((s) => s.title === "Backlog item")?.statusHint).toBe(
        backlog.name,
      );
      expect(prevA.sampleItems.find((s) => s.title === "QA item")?.statusHint).toBe("QA");
      expect(prevA.sampleItems.find((s) => s.title === "Canceled item")?.statusHint).toBe(
        canceled.name,
      );

      commitWorkspaceImport(dstWithCancel, {
        format: "b4work_json",
        content: payload,
        targetSpaceId: targetSp.space.id,
      });
      const dstStatusesA = new Map(
        dstWithCancel.listStatuses(targetSp.space.id).map((s) => [s.id, s]),
      );
      const dstItemsA = dstWithCancel.listItems({
        spaceId: targetSp.space.id,
        includeCompleted: true,
        includeArchived: true,
      });
      expect(
        dstStatusesA.get(dstItemsA.find((i) => i.title === "Backlog item")?.statusId ?? "")?.group,
      ).toBe("backlog");
      expect(
        dstStatusesA.get(dstItemsA.find((i) => i.title === "Active item")?.statusId ?? "")?.group,
      ).toBe("in_progress");
      expect(
        dstStatusesA.get(dstItemsA.find((i) => i.title === "QA item")?.statusId ?? "")?.name,
      ).toBe("QA");
      expect(
        dstStatusesA.get(dstItemsA.find((i) => i.title === "Done item")?.statusId ?? "")?.group,
      ).toBe("done");
      expect(dstItemsA.find((i) => i.title === "Done item")?.completedAt).toBe(
        "2026-12-20T12:00:00.000Z",
      );
      const canceledInTarget = dstItemsA.find((i) => i.title === "Canceled item");
      expect(dstStatusesA.get(canceledInTarget?.statusId ?? "")?.group).toBe("canceled");
      expect(canceledInTarget?.archivedAt).toBeNull();

      // B. Importing into an explicit target Space WITHOUT a Canceled status archives Canceled safely
      const blankSp = dstWithoutCancel.createSpace({ name: "Plain Space", template: "blank" });
      const prevB = previewWorkspaceImport(dstWithoutCancel, {
        format: "b4work_json",
        content: payload,
        targetSpaceId: blankSp.space.id,
      });
      expect(prevB.sampleItems.find((s) => s.title === "Canceled item")?.statusHint).toBe(
        "Archived",
      );
      expect(
        prevB.warnings.some((w) =>
          w.includes("archived because this Space has no Canceled status"),
        ),
      ).toBe(true);

      commitWorkspaceImport(dstWithoutCancel, {
        format: "b4work_json",
        content: payload,
        targetSpaceId: blankSp.space.id,
      });
      const openInBlank = dstWithoutCancel.listItems({ spaceId: blankSp.space.id });
      expect(openInBlank.some((i) => i.title === "Canceled item")).toBe(false);
      const archivedCanceled = dstWithoutCancel
        .listItems({ spaceId: blankSp.space.id, includeCompleted: true, includeArchived: true })
        .find((i) => i.title === "Canceled item");
      expect(archivedCanceled?.archivedAt).toBeTruthy();
      expect(archivedCanceled?.meta.canceledStatusFallback).toBe(true);

      // C. Importing with targetSpaceId: null ("No Space") also archives Canceled instead of reopening
      commitWorkspaceImport(dstNoSpace, {
        format: "b4work_json",
        content: payload,
        targetSpaceId: null,
      });
      expect(
        dstNoSpace.listItems({ includeCompleted: false }).some((i) => i.title === "Canceled item"),
      ).toBe(false);
      const canceledNoSpace = dstNoSpace
        .listItems({ includeCompleted: true, includeArchived: true })
        .find((i) => i.title === "Canceled item");
      expect(canceledNoSpace?.archivedAt).toBeTruthy();
      expect(canceledNoSpace?.meta.canceledStatusFallback).toBe(true);
    } finally {
      src.close();
      dstWithCancel.close();
      dstWithoutCancel.close();
      dstNoSpace.close();
    }
  });

  it("preserves custom Space statuses (initialStatuses) in position order and remaps SavedView.cycleIds after creating Cycles", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    const disabledCyclesDst = new B4WorkCore(":memory:");
    try {
      // 1. Project Space with custom workflow columns, custom colors, custom default, and Cycles
      const proj = src.createSpace({ name: "Release Pipeline", template: "project" });
      const reviewStatus = src.createStatus({
        spaceId: proj.space.id,
        group: "in_progress",
        name: "In Review",
        color: "#8b5cf6",
      });
      const qaStatus = src.createStatus({
        spaceId: proj.space.id,
        group: "in_progress",
        name: "QA",
        color: "#06b6d4",
      });
      // Make Backlog the default status and reorder QA before In Review
      const backlogSt = src.listStatuses(proj.space.id).find((s) => s.group === "backlog");
      if (!backlogSt) throw new Error("Expected backlog status");
      src.updateStatus(backlogSt.id, { isDefault: true });
      src.updateStatus(qaStatus.id, { position: 2 });

      // 2. Blank Space with a custom Canceled status added
      const blank = src.createSpace({ name: "Notes Board", template: "blank" });
      const blankCanceled = src.createStatus({
        spaceId: blank.space.id,
        group: "canceled",
        name: "Discarded",
        color: "#ef4444",
      });

      const cycleAlpha = src.createCycle({
        spaceId: proj.space.id,
        name: "Sprint Alpha",
        startDate: "2027-01-04",
        endDate: "2027-01-17",
      });
      const cycleBeta = src.createCycle({
        spaceId: proj.space.id,
        name: "Sprint Beta",
        startDate: "2027-01-18",
        endDate: "2027-01-31",
      });

      src.createItem({
        spaceId: proj.space.id,
        title: "Review release notes",
        statusId: reviewStatus.id,
        cycleId: cycleAlpha.id,
      });
      src.createItem({
        spaceId: proj.space.id,
        title: "Verify checkout",
        statusId: qaStatus.id,
        cycleId: cycleBeta.id,
      });
      src.createItem({
        spaceId: blank.space.id,
        title: "Old draft",
        statusId: blankCanceled.id,
      });

      const viewValid = {
        id: "sv-cycles-ok",
        name: "Active QA",
        filterText: "",
        statusIds: [reviewStatus.id, qaStatus.id],
        priorities: [],
        waitingOn: [],
        labelIds: [],
        cycleIds: [cycleAlpha.id, "active", "none"],
        blockedState: "all",
        showCompleted: false,
        sortKey: "status",
        sortAsc: true,
      };
      const viewMissingCycle = {
        id: "sv-cycles-missing",
        name: "Missing Cycle",
        filterText: "",
        statusIds: [],
        priorities: [],
        waitingOn: [],
        labelIds: [],
        cycleIds: [cycleBeta.id, "deleted-cycle-id"],
        blockedState: "all",
        showCompleted: true,
        sortKey: "status",
        sortAsc: true,
      };
      src.updateSpace(proj.space.id, {
        settings: { savedViews: [viewValid, viewMissingCycle] },
      });

      // Replace cycle IDs with non-explicit IDs (containing spaces/slashes) in the exported JSON so
      // commit MUST generate brand-new UUIDs and remap SavedView.cycleIds to the newly created IDs!
      const rawExport = buildWorkspaceJsonExport(src);
      const exportStr = JSON.stringify(rawExport)
        .replaceAll(cycleAlpha.id, "legacy cycle/alpha")
        .replaceAll(cycleBeta.id, "legacy cycle/beta");

      const preview = previewWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportStr,
      });
      // Preview recognizes custom statuses (no false warning on "Active QA" or "Old draft") and warns ONLY on "Missing Cycle"!
      expect(preview.warnings).toEqual([
        'The view "Missing Cycle" in Space "Release Pipeline" no longer filters by a status, label, list, or cycle that wasn\'t found.',
      ]);
      expect(preview.sampleItems.find((s) => s.title === "Review release notes")?.statusHint).toBe(
        "In Review",
      );
      expect(preview.sampleItems.find((s) => s.title === "Verify checkout")?.statusHint).toBe("QA");
      expect(preview.sampleItems.find((s) => s.title === "Old draft")?.statusHint).toBe(
        "Discarded",
      );

      const committed = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: exportStr,
      });
      expect(committed.warnings).toEqual([
        'The view "Missing Cycle" in Space "Release Pipeline" no longer filters by a status, label, list, or cycle that wasn\'t found.',
      ]);

      const dstProj = dst.listSpaces().find((s) => s.name === "Release Pipeline");
      const dstBlank = dst.listSpaces().find((s) => s.name === "Notes Board");
      if (!dstProj || !dstBlank) throw new Error("Expected imported Spaces");

      // Custom statuses preserved in exact position order, colors, and default!
      const srcProjStatuses = src.listStatuses(proj.space.id);
      const dstProjStatuses = dst.listStatuses(dstProj.id);
      expect(
        dstProjStatuses.map((s) => ({
          name: s.name,
          group: s.group,
          color: s.color,
          isDefault: s.isDefault,
        })),
      ).toEqual(
        srcProjStatuses.map((s) => ({
          name: s.name,
          group: s.group,
          color: s.color,
          isDefault: s.isDefault,
        })),
      );

      // Custom Canceled status preserved on blank Space, so item stays in "Discarded" (not archived!)
      const dstBlankStatuses = dst.listStatuses(dstBlank.id);
      const dstDiscarded = dstBlankStatuses.find((s) => s.name === "Discarded");
      expect(dstDiscarded?.group).toBe("canceled");
      const dstDraft = dst
        .listItems({ spaceId: dstBlank.id, includeCompleted: true, includeArchived: true })
        .find((i) => i.title === "Old draft");
      expect(dstDraft?.statusId).toBe(dstDiscarded?.id);
      expect(dstDraft?.archivedAt).toBeNull();

      // Saved views have remapped custom statusIds AND remapped cycleIds (preserving "active" / "none")!
      const dstCycles = dst.listCyclesWithProgress(dstProj.id);
      const dstAlpha = dstCycles.find((c) => c.cycle.name === "Sprint Alpha")?.cycle;
      const dstBeta = dstCycles.find((c) => c.cycle.name === "Sprint Beta")?.cycle;
      expect(dstAlpha && dstAlpha.id !== "legacy cycle/alpha").toBe(true);
      expect(dstBeta && dstBeta.id !== "legacy cycle/beta").toBe(true);

      const dstReviewSt = dstProjStatuses.find((s) => s.name === "In Review");
      const dstQaSt = dstProjStatuses.find((s) => s.name === "QA");
      const dstViews = readSavedViews(dstProj.settings);
      expect(dstViews.find((v) => v.name === "Active QA")).toMatchObject({
        statusIds: [dstReviewSt?.id, dstQaSt?.id],
        cycleIds: [dstAlpha?.id, "active", "none"],
      });
      expect(dstViews.find((v) => v.name === "Missing Cycle")).toMatchObject({
        cycleIds: [dstBeta?.id],
      });

      // Undo + Redo cleanly reverses and restores Cycles + SavedViews + custom statuses
      dst.undoBatch(committed.batchId);
      expect(dst.listSpaces().find((s) => s.name === "Release Pipeline")).toBeUndefined();
      dst.redoBatch(committed.batchId);
      const redoneProj = dst.listSpaces().find((s) => s.name === "Release Pipeline");
      expect(redoneProj).toBeTruthy();
      if (redoneProj) {
        expect(
          readSavedViews(redoneProj.settings).find((v) => v.name === "Active QA")?.cycleIds,
        ).toEqual([dstAlpha?.id, "active", "none"]);
      }

      // With Cycles disabled globally, specific cycleIds drop with a warning while sentinels stay
      disabledCyclesDst.setModuleConfig("cycles", { globalMode: "disabled" });
      const disabledPrev = previewWorkspaceImport(disabledCyclesDst, {
        format: "b4work_json",
        content: exportStr,
      });
      const disabledCommit = commitWorkspaceImport(disabledCyclesDst, {
        format: "b4work_json",
        content: exportStr,
      });
      expect(
        disabledPrev.warnings.some((w) =>
          w.includes('The view "Active QA" in Space "Release Pipeline" no longer filters'),
        ),
      ).toBe(true);
      expect(
        disabledCommit.warnings.some((w) =>
          w.includes('The view "Active QA" in Space "Release Pipeline" no longer filters'),
        ),
      ).toBe(true);
      const disabledProj = disabledCyclesDst
        .listSpaces()
        .find((s) => s.name === "Release Pipeline");
      expect(
        readSavedViews(disabledProj?.settings ?? {}).find((v) => v.name === "Active QA")?.cycleIds,
      ).toEqual(["active", "none"]);
    } finally {
      src.close();
      dst.close();
      disabledCyclesDst.close();
    }
  });

  it("round-trips meta.endDate, recurrence/request meta (with ID remapping on collision), and item.type (personal Later tasks and goals)", () => {
    const src = new B4WorkCore(":memory:");
    const dst = new B4WorkCore(":memory:");
    const targetSpaceDst = new B4WorkCore(":memory:");
    try {
      const sp = src.createSpace({ name: "Planning", template: "project" });

      // 1. Multi-day all-day event + multi-day timed event
      const retreat = src.createItem({
        spaceId: sp.space.id,
        title: "Team Retreat",
        scheduledFor: "2027-01-04",
        meta: { endDate: "2027-01-08" },
      });
      const course = src.createItem({
        spaceId: sp.space.id,
        title: "Workshop",
        scheduledFor: "2027-01-05",
        startTime: "09:00",
        meta: { endDate: "2027-01-06", endTime: "17:00" },
      });

      // 2. Recurring series with recurrenceAnchorDay, requestOn, recurrenceSeriesId, spawnedFromItemId
      const rootRecurring = src.createItem({
        spaceId: sp.space.id,
        title: "Pay invoice",
        scheduledFor: "2027-01-31",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
        meta: { recurrenceAnchorDay: 31 },
      });
      src.updateItem(rootRecurring.id, { completedAt: "2027-01-31T10:00:00.000Z" });
      // Find the spawned next occurrence (or create one directly with full recurrence/request meta)
      const spawned = src.createItem({
        spaceId: sp.space.id,
        title: "Pay invoice (Feb)",
        scheduledFor: "2027-02-28",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
        meta: {
          recurrenceAnchorDay: 31,
          requestOn: "2027-02-25",
          recurrenceSeriesId: rootRecurring.id,
          spawnedFromItemId: rootRecurring.id,
        },
      });

      // 3. Personal Later task (spaceId: null, scheduledFor: null, type: "task"), Intake item, and Goals
      const personalLaterTask = src.createItem({
        spaceId: null,
        scheduledFor: null,
        type: "task",
        title: "Organize garage shelves",
      });
      expect(personalLaterTask.type).toBe("task");
      const intakeItem = src.createItem({
        spaceId: null,
        scheduledFor: null,
        type: "intake",
        title: "Untriaged thought",
      });
      expect(intakeItem.type).toBe("task");
      expect(intakeItem.listId).toBe(src.getInboxList()?.list.id);
      const spaceGoal = src.createItem({
        spaceId: sp.space.id,
        type: "goal",
        title: "Ship v2 cleanly",
      });
      const personalGoal = src.createItem({
        spaceId: null,
        type: "goal",
        title: "Run a half marathon",
      });

      const exported = buildWorkspaceJsonExport(src);

      // Put an unrelated item in `dst` colliding with `rootRecurring.id` AND place `spawned` BEFORE
      // `rootRecurring` in the JSON array to verify order-independent ID remapping!
      dst.createItem({
        id: rootRecurring.id,
        spaceId: null,
        title: "Unrelated existing colliding item",
      });
      const reorderedItems = [...exported.items].sort((a, b) =>
        a.id === spawned.id ? -1 : b.id === spawned.id ? 1 : 0,
      );
      // Also inject one item with an invalid endDate (< scheduledFor) to verify validation warning
      const tampered = {
        ...exported,
        items: [
          ...reorderedItems,
          {
            id: "bad-end-date-item",
            spaceId: sp.space.id,
            type: "task",
            title: "Broken Span",
            scheduledFor: "2027-01-10",
            meta: { endDate: "2027-01-05" },
          },
        ],
      };

      const committed = commitWorkspaceImport(dst, {
        format: "b4work_json",
        content: JSON.stringify(tampered),
      });
      expect(
        committed.warnings.some((w) =>
          w.includes('Skipped invalid endDate "2027-01-05" on "Broken Span"'),
        ),
      ).toBe(true);

      const dstRetreat = dst.getItem(retreat.id);
      expect(dstRetreat?.meta.endDate).toBe("2027-01-08");

      const dstCourse = dst.getItem(course.id);
      expect(dstCourse?.meta.endDate).toBe("2027-01-06");
      expect(dstCourse?.meta.endTime).toBe("17:00");
      expect(dstCourse?.meta.startTime).toBe("09:00");

      const dstBroken = dst
        .listItems({ includeCompleted: true })
        .find((i) => i.title === "Broken Span");
      expect(dstBroken?.meta.endDate).toBeUndefined();

      // Root recurring item collided with existing ID -> assigned a fresh UUID;
      // spawned occurrence remapped BOTH recurrenceSeriesId and spawnedFromItemId to that fresh UUID!
      const dstRoot = dst
        .listItems({ includeCompleted: true })
        .find((i) => i.title === "Pay invoice");
      expect(dstRoot).toBeTruthy();
      expect(dstRoot?.id).not.toBe(rootRecurring.id);
      expect(dstRoot?.meta.recurrenceAnchorDay).toBe(31);

      const dstSpawned = dst.getItem(spawned.id);
      expect(dstSpawned?.meta.recurrenceAnchorDay).toBe(31);
      expect(dstSpawned?.meta.requestOn).toBe("2027-02-25");
      expect(dstSpawned?.meta.recurrenceSeriesId).toBe(dstRoot?.id);
      expect(dstSpawned?.meta.spawnedFromItemId).toBe(dstRoot?.id);

      // Personal Later task stayed outside Intake, Intake item stayed in Inbox list, Goals kept "goal"!
      expect(dst.getItem(personalLaterTask.id)?.type).toBe("task");
      expect(dst.getItem(intakeItem.id)?.type).toBe("task");
      expect(dst.listItems({ intakeOnly: true }).map((i) => i.id)).toContain(intakeItem.id);
      expect(dst.listItems({ intakeOnly: true }).map((i) => i.id)).not.toContain(
        personalLaterTask.id,
      );
      expect(dst.getItem(spaceGoal.id)?.type).toBe("goal");
      expect(dst.getItem(personalGoal.id)?.type).toBe("goal");

      // Importing an Intake item into an explicit target Space converts it safely to "task" without throwing
      const targetSp = targetSpaceDst.createSpace({ name: "Drop Zone", template: "project" });
      commitWorkspaceImport(targetSpaceDst, {
        format: "b4work_json",
        content: JSON.stringify(exported),
        targetSpaceId: targetSp.space.id,
      });
      const movedIntake = targetSpaceDst
        .listItems({ spaceId: targetSp.space.id })
        .find((i) => i.title === "Untriaged thought");
      expect(movedIntake?.type).toBe("task");
      const movedGoal = targetSpaceDst
        .listItems({ spaceId: targetSp.space.id })
        .find((i) => i.title === "Run a half marathon");
      expect(movedGoal?.type).toBe("goal");
    } finally {
      src.close();
      dst.close();
      targetSpaceDst.close();
    }
  });

  it("infers custom CSV status groups, parses Linear Canceled column, and never reopens completed items on open custom statuses", () => {
    const csv = [
      "ID,Team,Title,Status,Completed,Canceled",
      "APP-1,Platform,Ship v2 API,Released,2026-12-12T15:00:00.000Z,",
      "APP-2,Platform,Legacy XML export,Won't Fix,,2026-12-10T10:00:00.000Z",
      "APP-3,Platform,Verify checkout flow,In Progress - QA,,",
    ].join("\n");

    // 1. Fresh import into new Space: infers Released -> done, Won't Fix -> canceled, In Progress - QA -> in_progress
    const fresh = new B4WorkCore(":memory:");
    try {
      const prev = previewWorkspaceImport(fresh, { format: "auto", content: csv });
      expect(prev.sampleItems.find((s) => s.title === "APP-1 Ship v2 API")?.statusHint).toBe(
        "Released",
      );
      expect(prev.sampleItems.find((s) => s.title === "APP-2 Legacy XML export")?.statusHint).toBe(
        "Won't Fix",
      );
      expect(
        prev.sampleItems.find((s) => s.title === "APP-3 Verify checkout flow")?.statusHint,
      ).toBe("In Progress - QA");

      commitWorkspaceImport(fresh, { format: "auto", content: csv });
      const space = fresh.listSpaces().find((s) => s.name === "Platform");
      expect(space).toBeTruthy();
      if (!space) return;
      const statuses = fresh.listStatuses(space.id);
      const statusById = new Map(statuses.map((s) => [s.id, s]));

      const items = fresh.listItems({
        spaceId: space.id,
        includeCompleted: true,
        includeArchived: true,
      });
      const released = items.find((i) => i.title === "APP-1 Ship v2 API");
      expect(statusById.get(released?.statusId ?? "")).toMatchObject({
        name: "Released",
        group: "done",
      });
      expect(released?.completedAt).toBe("2026-12-12T15:00:00.000Z");

      const wontFix = items.find((i) => i.title === "APP-2 Legacy XML export");
      expect(statusById.get(wontFix?.statusId ?? "")).toMatchObject({
        name: "Won't Fix",
        group: "canceled",
      });
      expect(wontFix?.completedAt).toBeNull();
      expect(wontFix?.archivedAt).toBeNull();
      expect(
        fresh
          .listItems({ spaceId: space.id, statusGroup: ["backlog", "todo", "in_progress"] })
          .some((i) => i.title === "APP-2 Legacy XML export"),
      ).toBe(false);

      const qa = items.find((i) => i.title === "APP-3 Verify checkout flow");
      expect(statusById.get(qa?.statusId ?? "")).toMatchObject({
        name: "In Progress - QA",
        group: "in_progress",
      });
      expect(qa?.completedAt).toBeNull();
    } finally {
      fresh.close();
    }

    // 2. Existing Space where "Released" is an OPEN (todo) status: completed items fall back to Done instead of reopening!
    const existing = new B4WorkCore(":memory:");
    try {
      const sp = existing.createSpace({ name: "Platform", template: "project" });
      existing.createStatus({ spaceId: sp.space.id, name: "Released", group: "todo" });
      existing.createStatus({ spaceId: sp.space.id, name: "Won't Fix", group: "todo" });

      const prev = previewWorkspaceImport(existing, {
        format: "auto",
        content: csv,
        targetSpaceId: sp.space.id,
      });
      expect(prev.sampleItems.find((s) => s.title === "APP-1 Ship v2 API")?.statusHint).toBe(
        "Done",
      );
      expect(prev.sampleItems.find((s) => s.title === "APP-2 Legacy XML export")?.statusHint).toBe(
        "Canceled",
      );
      expect(
        prev.sampleItems.find((s) => s.title === "APP-3 Verify checkout flow")?.statusHint,
      ).toBe("In Progress");

      commitWorkspaceImport(existing, {
        format: "auto",
        content: csv,
        targetSpaceId: sp.space.id,
      });
      const statusById = new Map(existing.listStatuses(sp.space.id).map((s) => [s.id, s]));
      const items = existing.listItems({
        spaceId: sp.space.id,
        includeCompleted: true,
        includeArchived: true,
      });

      const released = items.find((i) => i.title === "APP-1 Ship v2 API");
      expect(statusById.get(released?.statusId ?? "")?.group).toBe("done");
      expect(released?.completedAt).toBe("2026-12-12T15:00:00.000Z");

      const wontFix = items.find((i) => i.title === "APP-2 Legacy XML export");
      expect(statusById.get(wontFix?.statusId ?? "")?.group).toBe("canceled");
      expect(wontFix?.completedAt).toBeNull();

      const qa = items.find((i) => i.title === "APP-3 Verify checkout flow");
      expect(statusById.get(qa?.statusId ?? "")?.group).toBe("in_progress");
    } finally {
      existing.close();
    }

    // 3. Generic CSV with canceled_at and no Space archives canceled items cleanly with completedAt: null
    const noSpace = new B4WorkCore(":memory:");
    try {
      const genericCsv = [
        "Title,Status,Completed At,Canceled At",
        "Shipped item,Released,2026-12-12T15:00:00.000Z,",
        "Dropped item,Won't Fix,,2026-12-10T10:00:00.000Z",
      ].join("\n");
      const prev = previewWorkspaceImport(noSpace, {
        format: "generic_csv",
        content: genericCsv,
        targetSpaceId: null,
      });
      expect(prev.sampleItems.find((s) => s.title === "Dropped item")?.statusHint).toBe("Archived");
      expect(prev.warnings.some((w) => w.includes("canceled item can't stay Canceled"))).toBe(true);

      commitWorkspaceImport(noSpace, {
        format: "generic_csv",
        content: genericCsv,
        targetSpaceId: null,
      });
      const all = noSpace.listItems({
        includeCompleted: true,
        includeArchived: true,
      });
      const shipped = all.find((i) => i.title === "Shipped item");
      expect(shipped?.completedAt).toBe("2026-12-12T15:00:00.000Z");
      const dropped = all.find((i) => i.title === "Dropped item");
      expect(dropped?.completedAt).toBeNull();
      expect(dropped?.archivedAt).toBeTruthy();
      expect(dropped?.meta.canceledStatusFallback).toBe(true);
    } finally {
      noSpace.close();
    }
  });

  it("warns and skips truncated Teams when Linear CSV exceeds 20 Teams without dumping issues into Intake", () => {
    const rows = ["ID,Team,Title,Status,Parent issue"];
    for (let i = 1; i <= 22; i += 1) {
      rows.push(`T${i}-1,Team ${i},Issue for Team ${i},Todo,`);
    }
    // Sub-issue in Team 1 whose parent belongs to truncated Team 21 should also be skipped (not orphaned!)
    rows.push("T1-2,Team 1,Orphaned subtask of truncated Team 21,Todo,T21-1");
    const csv = rows.join("\n");

    const core = new B4WorkCore(":memory:");
    try {
      const preview = previewWorkspaceImport(core, { format: "auto", content: csv });
      expect(preview.detectedFormat).toBe("linear_csv");
      expect(preview.truncated).toBe(true);
      expect(preview.inFile?.spaces).toBe(22);
      expect(preview.inFile?.items).toBe(23);
      expect(preview.counts.spacesToCreate).toBe(20);
      expect(preview.counts.items).toBe(20);
      expect(preview.counts.subtasks).toBe(0);
      expect(preview.warnings[0]).toBe("2 Spaces were left out (limit is 20 per import).");
      expect(preview.warnings[1]).toBe("3 items were left out because their Space was skipped.");

      const committed = commitWorkspaceImport(core, { format: "auto", content: csv });
      expect(committed.created.spaces).toBe(20);
      expect(committed.created.items).toBe(20);
      expect(committed.created.subtasks).toBe(0);
      expect(committed.warnings[0]).toBe("2 Spaces were left out (limit is 20 per import).");
      expect(committed.warnings[1]).toBe("3 items were left out because their Space was skipped.");
      // ZERO issues silently dumped into Intake (No Space)!
      expect(
        core.listItems({ spaceId: null, includeCompleted: true, includeArchived: true }),
      ).toEqual([]);
      expect(core.listSpaces()).toHaveLength(20);
    } finally {
      core.close();
    }
  });

  it("preserves subtask labels, cycles, Estimates, and custom statuses across Linear cross-Team parent links and breaks cycles safely", () => {
    const csv = [
      "ID,Team,Title,Status,Estimate,Priority,Project,Labels,Cycle Name,Cycle Start,Cycle End,Parent issue",
      // Sub-issue and grandchild appear BEFORE parent in the CSV to verify order-independence!
      "QA-3,QA,Run regression suite,In Progress - QA,1,Medium,,Regression,Sprint 4,2027-01-04,2027-01-17,DES-2",
      'DES-2,Design,Polish checkout UI,In Progress,2,High,Redesign,"UI, Polish",Sprint 4,2027-01-04,2027-01-17,ENG-1',
      "ENG-1,Engineering,Checkout v2,In Progress,,High,,,,,",
      // Cyclic cross-Team parent links must break cleanly without infinite recursion
      "CYC-1,Engineering,Cycle A,Todo,5,,LoopProj,LoopTag,,,,CYC-2",
      "CYC-2,Design,Cycle B,Todo,3,,LoopProj,LoopTag,,,,CYC-1",
    ].join("\n");

    const core = new B4WorkCore(":memory:");
    try {
      const preview = previewWorkspaceImport(core, { format: "auto", content: csv });
      expect(preview.warnings.some((w) => w.includes("Broke cyclic parent reference"))).toBe(true);

      commitWorkspaceImport(core, { format: "auto", content: csv });
      const eng = core.listSpaces().find((s) => s.name === "Engineering");
      expect(eng).toBeTruthy();
      if (!eng) return;

      const engStatuses = new Map(core.listStatuses(eng.id).map((s) => [s.id, s]));
      const engLabels = new Map(core.listLabels({ spaceId: eng.id }).map((l) => [l.id, l.name]));
      const engCycles = core.listCyclesWithProgress(eng.id);
      expect(engCycles.map((c) => c.cycle.name)).toContain("Sprint 4");
      const sprint4 = engCycles.find((c) => c.cycle.name === "Sprint 4")?.cycle;

      const engItems = core.listItems({
        spaceId: eng.id,
        includeCompleted: true,
        includeArchived: true,
      });
      const parent = engItems.find((i) => i.title === "ENG-1 Checkout v2");
      const child = engItems.find((i) => i.title === "DES-2 Polish checkout UI");
      const grandchild = engItems.find((i) => i.title === "QA-3 Run regression suite");

      expect(parent).toBeTruthy();
      expect(child?.parentId).toBe(parent?.id);
      expect(grandchild?.parentId).toBe(child?.id);

      // Cross-Team subtask & grandchild kept labels, Project label, Cycle, Estimate, and custom status in Engineering!
      expect(child?.labelIds.map((id) => engLabels.get(id)).sort()).toEqual([
        "Polish",
        "Redesign",
        "UI",
      ]);
      expect(child?.cycleId).toBe(sprint4?.id);
      expect(child?.fields.estimate).toBe(2);

      expect(grandchild?.labelIds.map((id) => engLabels.get(id))).toEqual(["Regression"]);
      expect(grandchild?.cycleId).toBe(sprint4?.id);
      expect(grandchild?.fields.estimate).toBe(1);
      expect(
        Array.from(engStatuses.values()).some(
          (s) => s.name === "In Progress - QA" && s.group === "in_progress",
        ),
      ).toBe(true);
      expect(engStatuses.get(grandchild?.statusId ?? "")?.group).toBe("in_progress");
    } finally {
      core.close();
    }
  });

  it("ignores sub-cent habit dailyTarget and entry values in B4Work JSON imports instead of crashing SQLite CHECK", () => {
    const payload = {
      schemaVersion: 2,
      b4workVersion: "1.8.0",
      exportedAt: "2026-12-22T12:00:00.000Z",
      spaces: [],
      labels: [],
      items: [],
      pages: [],
      habits: [
        {
          id: "hab-subcent",
          spaceId: null,
          title: "Tiny drops",
          targetPerWeek: 5,
          dailyTarget: 0.001,
          unit: "drops",
          color: "#10b981",
          entries: [
            { dateKey: "2026-12-21", completed: false, value: 0.004, note: "Almost nothing" },
          ],
        },
        {
          id: "hab-valid-cent",
          spaceId: null,
          title: "Precise dose",
          targetPerWeek: 7,
          dailyTarget: 0.01,
          unit: "ml",
          color: "#3b82f6",
          entries: [{ dateKey: "2026-12-21", completed: true, value: 0.01, note: "Exact" }],
        },
      ],
    };

    const core = new B4WorkCore(":memory:");
    try {
      const committed = commitWorkspaceImport(core, {
        format: "b4work_json",
        content: JSON.stringify(payload),
      });
      expect(committed.created.habits).toBe(2);
      const subcent = core.getHabit("hab-subcent");
      expect(subcent?.dailyTarget).toBeNull();
      expect(subcent?.unit).toBe("");
      const subcentDay = core
        .getHabitHistory("hab-subcent", { dateKey: "2026-12-22", days: 3 })
        .find((d) => d.dateKey === "2026-12-21");
      expect(subcentDay?.value).toBeUndefined();
      expect(subcentDay?.note).toBe("Almost nothing");

      const valid = core.getHabit("hab-valid-cent");
      expect(valid?.dailyTarget).toBe(0.01);
      expect(valid?.unit).toBe("ml");
      const validDay = core
        .getHabitHistory("hab-valid-cent", { dateKey: "2026-12-22", days: 3 })
        .find((d) => d.dateKey === "2026-12-21");
      expect(validDay?.value).toBe(0.01);
    } finally {
      core.close();
    }
  });
});
