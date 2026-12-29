import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import {
  expandIcsEventOccurrences,
  expandIcsEventOccurrencesDetailed,
  parseIcsEvents,
  parseIcsInvitation,
  syncIcsToCore,
} from "../connectors.ts";
import {
  isValidIanaTimeZone,
  OUTLOOK_DISPLAY_TZ_TO_IANA,
  parseIcsContentLine,
  WINDOWS_TZ_TO_IANA,
} from "../icsTimezones.ts";
import { commitWorkspaceImport, previewWorkspaceImport } from "../importer.ts";

function withTimeZone<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (prev === undefined) Reflect.deleteProperty(process.env, "TZ");
    else process.env.TZ = prev;
  }
}

describe("Todoist CSV importer (#53)", () => {
  it("imports DEADLINE, DURATION, repeating & word dates, day slots, Unicode @labels, comments, and preserves unparseable dates in notes", () => {
    // Fixed clock: Thu 2026-12-24 10:00 local
    const core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 24, 10, 0, 0),
    });
    try {
      const csv = [
        "TYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT,DEADLINE",
        "meta,view_style=list,,,,,,,,,,,",
        "section,Moving house,,,,,,,,,,,",
        "task,Hand in the keys,Return both sets,1,1,,,today at 11:00,,,30,minute,2027-03-31",
        "note,They quoted 480 last year,,4,1,Alex (123),,2026-12-20 14:30,,,,,",
        "task,Water the plants,,3,1,,,every Friday,,,15,minute,",
        "task,Pay electricity,,2,1,,,every month @ 13:00,,,1,hour,",
        "task,Check mail,,4,1,,,every weekday,,,10,,",
        "task,Clean filters,,4,1,,,every 2 weeks,,,45,minutes,",
        "task,Backup photos,,4,1,,,every day,,,20,minute,",
        "task,Renew lease,,2,1,,,every year,,,,",
        "task,Water orchids,,4,1,,,every 3rd Friday,,,600,minute,not-a-deadline",
        "task,Angebot schreiben @büro,,4,1,,,2027-01-08 09:30,,,,",
        "task,Réserver la table @café @soir,,4,1,,,tomorrow at 19:00,,,,",
        "task,Llamar a la escuela @niños,,4,1,,,,,,,",
        "task,買い物 @家,,4,1,,,,,,,",
        "task,Email alex@example.com about Lunch @ noon,,4,1,,,,,,,",
      ].join("\n");

      const preview = previewWorkspaceImport(core, {
        format: "auto",
        content: csv,
        createSpaceName: "Moving",
      });
      expect(preview.detectedFormat).toBe("todoist_csv");
      expect(preview.counts.spacesToCreate).toBe(1);
      expect(preview.counts.items).toBe(13);
      expect(preview.counts.comments).toBe(1);
      expect(preview.counts.skipped).toBe(0);
      expect(
        preview.warnings.some(
          (w) => w === '"Water orchids" gets no day, because "every 3rd Friday" isn\'t a date.',
        ),
      ).toBe(true);
      expect(
        preview.warnings.some(
          (w) => w === '"Water orchids" gets no deadline, because "not-a-deadline" isn\'t a date.',
        ),
      ).toBe(true);
      expect(
        preview.warnings.some(
          (w) =>
            w === '"Water orchids" gets no estimate, because "600 minute" is longer than 8 hours.',
        ),
      ).toBe(true);

      const committed = commitWorkspaceImport(core, {
        format: "auto",
        content: csv,
        createSpaceName: "Moving",
      });
      const space = core.listSpaces().find((s) => s.name === "Moving");
      expect(space).toBeTruthy();
      if (!space) return;

      const items = core.listItems({ spaceId: space.id, includeCompleted: true });
      const labels = core.listLabels({ spaceId: space.id });
      const labelNamesById = new Map(labels.map((l) => [l.id, l.name]));

      const keys = items.find((i) => i.title === "Hand in the keys");
      expect(keys?.dueAt).toBe("2027-03-31T23:59:59.000Z");
      expect(keys?.scheduledFor).toBe("2026-12-24");
      expect(keys?.daySlot).toBe("morning");
      expect(keys?.estimatedMinutes).toBe(30);
      expect(keys?.priority).toBe("urgent");
      const keyComments = keys ? core.listItemComments(keys.id) : [];
      expect(keyComments).toHaveLength(1);
      expect(keyComments[0]?.body).toBe("They quoted 480 last year");
      expect(keyComments[0]?.actorId).toBe("Alex");

      const plants = items.find((i) => i.title === "Water the plants");
      expect(plants?.scheduledFor).toBe("2026-12-25"); // Next Friday from Thu Dec 24
      expect(plants?.repeatRule).toEqual({ frequency: "weekly", interval: 1, from: "scheduled" });
      expect(plants?.estimatedMinutes).toBe(15);

      const electricity = items.find((i) => i.title === "Pay electricity");
      expect(electricity?.scheduledFor).toBe("2026-12-24");
      expect(electricity?.daySlot).toBe("afternoon");
      expect(electricity?.repeatRule).toEqual({
        frequency: "monthly",
        interval: 1,
        from: "scheduled",
      });
      expect(electricity?.estimatedMinutes).toBe(60);

      const mail = items.find((i) => i.title === "Check mail");
      expect(mail?.scheduledFor).toBe("2026-12-24");
      expect(mail?.repeatRule).toEqual({ frequency: "weekdays", interval: 1, from: "scheduled" });
      expect(mail?.estimatedMinutes).toBe(10);

      const filters = items.find((i) => i.title === "Clean filters");
      expect(filters?.repeatRule).toEqual({ frequency: "weekly", interval: 2, from: "scheduled" });
      expect(filters?.estimatedMinutes).toBe(45);

      const backup = items.find((i) => i.title === "Backup photos");
      expect(backup?.repeatRule).toEqual({ frequency: "daily", interval: 1, from: "scheduled" });

      const lease = items.find((i) => i.title === "Renew lease");
      expect(lease?.repeatRule).toEqual({ frequency: "monthly", interval: 12, from: "scheduled" });

      // Unparseable date/deadline/duration preserved in notes
      const orchids = items.find((i) => i.title === "Water orchids");
      expect(orchids?.scheduledFor).toBeNull();
      expect(orchids?.dueAt).toBeNull();
      expect(orchids?.estimatedMinutes).toBeNull();
      expect(orchids?.description).toContain("Date in Todoist: every 3rd Friday");
      expect(orchids?.description).toContain("Deadline in Todoist: not-a-deadline");
      expect(orchids?.description).toContain("Duration in Todoist: 600 minute");

      // Accented & CJK @labels read cleanly up to next space
      const angebot = items.find((i) => i.title === "Angebot schreiben");
      expect(angebot).toBeTruthy();
      expect(angebot?.scheduledFor).toBe("2027-01-08");
      expect(angebot?.daySlot).toBe("morning");
      expect(angebot?.labelIds.map((id) => labelNamesById.get(id))).toEqual(["büro"]);

      const reserver = items.find((i) => i.title === "Réserver la table");
      expect(reserver).toBeTruthy();
      expect(reserver?.scheduledFor).toBe("2026-12-25");
      expect(reserver?.daySlot).toBe("evening");
      expect(reserver?.labelIds.map((id) => labelNamesById.get(id)).sort()).toEqual([
        "café",
        "soir",
      ]);

      const llamar = items.find((i) => i.title === "Llamar a la escuela");
      expect(llamar).toBeTruthy();
      expect(llamar?.labelIds.map((id) => labelNamesById.get(id))).toEqual(["niños"]);

      const kaimono = items.find((i) => i.title === "買い物");
      expect(kaimono).toBeTruthy();
      expect(kaimono?.labelIds.map((id) => labelNamesById.get(id))).toEqual(["家"]);

      // Email addresses and "Lunch @ noon" stay intact with no labels
      const emailTask = items.find((i) => i.title === "Email alex@example.com about Lunch @ noon");
      expect(emailTask).toBeTruthy();
      expect(emailTask?.labelIds).toEqual([]);

      // Undo takes the entire Todoist import (Space, items, comments, labels) back atomically
      core.undoBatch(committed.batchId);
      expect(core.listSpaces().find((s) => s.name === "Moving")).toBeUndefined();
    } finally {
      core.close();
    }
  });
});

describe("Trello Board JSON importer (#54)", () => {
  it("preserves board lists as statuses in pos order, card order, comments, links, start dates, checklist due dates, colors, unused-label filtering, and completion dates/Metrics", () => {
    const core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 28, 12, 0, 0),
    });
    try {
      const trelloJson = JSON.stringify({
        name: "Kitchen Remodel",
        desc: "Renovation plan",
        lists: [
          { id: "l-done", name: "Done", closed: false, pos: 500 },
          { id: "l-doing", name: "Doing", closed: false, pos: 400 },
          { id: "l-plumber", name: "Waiting for the plumber", closed: false, pos: 300 },
          { id: "l-week", name: "This week", closed: false, pos: 200 },
          { id: "l-ideas", name: "Ideas", closed: false, pos: 100 },
          { id: "l-arch", name: "Old List", closed: true, pos: 600 },
        ],
        labels: [
          { id: "lbl-sky", name: "Plumbing", color: "sky_dark" },
          { id: "lbl-blue", name: "Electrical", color: "blue_dark" },
          { id: "lbl-unused", name: "Never used", color: "red" },
        ],
        cards: [
          {
            id: "c-week-2",
            idList: "l-week",
            name: "Order tiles",
            pos: 200,
            closed: false,
            idLabels: ["lbl-sky"],
            start: "2027-01-10T12:00:00.000Z",
            due: "2027-01-15T12:00:00.000Z",
            dueComplete: false,
            attachments: [
              { id: "a1", name: "Quote from the shop", url: "https://shop.example/quote-42" },
              { id: "a2", name: "Bad link", url: "javascript:alert(1)" },
            ],
          },
          {
            id: "c-week-1",
            idList: "l-week",
            name: "Choose the worktop",
            pos: 100,
            closed: false,
            idLabels: ["lbl-blue"],
            dueComplete: false,
          },
          {
            id: "c-plumber",
            idList: "l-plumber",
            name: "Pipe inspection",
            pos: 100,
            closed: false,
          },
          {
            id: "c-doing-done",
            idList: "l-doing",
            name: "Measure cabinets",
            pos: 100,
            closed: false,
            dueComplete: true,
            dateLastActivity: "2025-06-15T10:30:00.000Z",
          },
          {
            id: "c-done-old",
            idList: "l-done",
            name: "Old finished card",
            pos: 100,
            closed: false,
            dateLastActivity: "2024-08-10T15:00:00.000Z",
          },
          {
            id: "c-done-nodate",
            idList: "l-done",
            name: "Undated finished card",
            pos: 200,
            closed: false,
          },
          { id: "c-arch-1", idList: "l-ideas", name: "Archived card", closed: true },
          { id: "c-arch-2", idList: "l-arch", name: "Card in archived list", closed: false },
        ],
        checklists: [
          {
            id: "cl-2",
            idCard: "c-week-1",
            name: "On the day",
            pos: 200,
            checkItems: [
              {
                name: "Check delivery",
                state: "incomplete",
                pos: 200,
                due: "2027-01-12T12:00:00.000Z",
              },
              { name: "Clear hallway", state: "complete", pos: 100 },
            ],
          },
          {
            id: "cl-1",
            idCard: "c-week-1",
            name: "Before ordering",
            pos: 100,
            checkItems: [{ name: "Confirm samples", state: "incomplete", pos: 100 }],
          },
        ],
        actions: [
          {
            id: "act-2",
            type: "commentCard",
            date: "2026-12-20T16:00:00.000Z",
            memberCreator: { fullName: "Alex Rivera" },
            data: { card: { id: "c-week-1" }, text: "Second comment" },
          },
          {
            id: "act-1",
            type: "commentCard",
            date: "2026-12-19T09:00:00.000Z",
            memberCreator: { username: "sam" },
            data: { card: { id: "c-week-1" }, text: "First comment" },
          },
        ],
      });

      const preview = previewWorkspaceImport(core, { format: "auto", content: trelloJson });
      expect(preview.detectedFormat).toBe("trello_json");
      expect(preview.counts.spacesToCreate).toBe(1);
      expect(preview.counts.labelsToCreate).toBe(2); // "Never used" excluded!
      expect(preview.counts.comments).toBe(2);
      expect(preview.counts.skipped).toBe(2);
      expect(preview.skippedSummary).toBe("2 archived cards");
      expect(preview.undatedCompletedCount).toBe(2); // "Undated finished card" + "Clear hallway" (no dateLastActivity on c-week-1)
      // Preview statusHint shows the exact statuses the cards will get
      expect(preview.sampleItems.find((s) => s.title === "Order tiles")?.statusHint).toBe(
        "This week",
      );
      expect(preview.sampleItems.find((s) => s.title === "Measure cabinets")?.statusHint).toBe(
        "Done",
      );

      const committed = commitWorkspaceImport(core, { format: "auto", content: trelloJson });
      const space = core.listSpaces().find((s) => s.name === "Kitchen Remodel");
      expect(space).toBeTruthy();
      if (!space) return;

      // Board lists became Space statuses in exact Trello pos order!
      const statuses = core.listStatuses(space.id);
      expect(statuses.map((s) => s.name)).toEqual([
        "Ideas",
        "This week",
        "Waiting for the plumber",
        "Doing",
        "Done",
      ]);
      const statusNameById = new Map(statuses.map((s) => [s.id, s.name]));

      // Cards in "This week" keep Trello pos order: "Choose the worktop" (100) before "Order tiles" (200)
      const thisWeekStatus = statuses.find((s) => s.name === "This week");
      const thisWeekItems = core.listItems({
        spaceId: space.id,
        statusId: thisWeekStatus?.id,
        topLevelOnly: true,
      });
      expect(thisWeekItems.map((i) => i.title)).toEqual(["Choose the worktop", "Order tiles"]);

      const allItems = core.listItems({ spaceId: space.id, includeCompleted: true });
      const orderTiles = allItems.find((i) => i.title === "Order tiles");
      expect(orderTiles?.scheduledFor).toBe("2027-01-10");
      expect(orderTiles?.dueAt).toBe("2027-01-15T23:59:59.000Z");
      expect(orderTiles?.meta.links).toEqual([
        expect.objectContaining({
          title: "Quote from the shop",
          url: "https://shop.example/quote-42",
        }),
      ]);

      const plumber = allItems.find((i) => i.title === "Pipe inspection");
      expect(statusNameById.get(plumber?.statusId ?? "")).toBe("Waiting for the plumber");

      // Card in Doing marked dueComplete -> Done with dateLastActivity
      const cabinets = allItems.find((i) => i.title === "Measure cabinets");
      expect(statusNameById.get(cabinets?.statusId ?? "")).toBe("Done");
      expect(cabinets?.completedAt).toBe("2025-06-15T10:30:00.000Z");

      // Old finished card gets dateLastActivity; undated finished card does NOT count in today's Metrics!
      const oldDone = allItems.find((i) => i.title === "Old finished card");
      expect(oldDone?.completedAt).toBe("2024-08-10T15:00:00.000Z");
      const undatedDone = allItems.find((i) => i.title === "Undated finished card");
      expect(undatedDone?.completedAt).toBeTruthy();
      expect(undatedDone?.meta.undatedCompletion).toBe(true);

      const metrics = core.getMetricsSummary({ days: 7, dateKey: "2026-12-28" });
      expect(metrics.total.itemsDone).toBe(0);

      // Comments imported chronologically with timestamps
      const worktop = allItems.find((i) => i.title === "Choose the worktop");
      const comments = worktop ? core.listItemComments(worktop.id) : [];
      expect(comments.map((c) => c.body)).toEqual(["First comment", "Second comment"]);
      expect(comments[0]?.createdAt).toBe("2026-12-19T09:00:00.000Z");
      expect(comments[1]?.createdAt).toBe("2026-12-20T16:00:00.000Z");

      // Checklist subtasks keep checklist pos order, item pos order, checklist name, and due date
      const subs = worktop ? core.listItems({ parentId: worktop.id, includeCompleted: true }) : [];
      expect(subs.map((s) => s.title)).toEqual([
        "Confirm samples",
        "Clear hallway",
        "Check delivery",
      ]);
      expect(subs[0]?.description).toContain("Checklist: Before ordering");
      expect(subs[2]?.description).toContain("Checklist: On the day");
      expect(subs[2]?.dueAt).toBe("2027-01-12T23:59:59.000Z");

      // Label colors & unused label filtering
      const importedLabels = core.listLabels({ spaceId: space.id });
      expect(importedLabels.map((l) => l.name).sort()).toEqual(["Electrical", "Plumbing"]);
      expect(importedLabels.find((l) => l.name === "Plumbing")?.color).toBe("#0891b2"); // sky_dark
      expect(importedLabels.find((l) => l.name === "Electrical")?.color).toBe("#2563eb"); // blue_dark

      // Re-importing the same board warns that a Space with this name is already here
      const reimportPreview = previewWorkspaceImport(core, { format: "auto", content: trelloJson });
      expect(
        reimportPreview.warnings.some((w) =>
          w.includes('A Space named "Kitchen Remodel" is already here'),
        ),
      ).toBe(true);

      // Importing into an existing Space lacking "Waiting for the plumber" keeps list name as label
      // and shows the actual resolved status ("Todo") in preview
      const existingSp = core.createSpace({ name: "Home", template: "project" });
      const existingPreview = previewWorkspaceImport(core, {
        format: "auto",
        content: trelloJson,
        targetSpaceId: existingSp.space.id,
      });
      expect(existingPreview.sampleItems.find((s) => s.title === "Order tiles")?.statusHint).toBe(
        "Todo",
      );
      expect(existingPreview.labelNames).toContain("This week");
      expect(existingPreview.labelNames).toContain("Waiting for the plumber");

      // Atomic Undo + Redo takes back and restores the whole Trello board cleanly!
      core.undoBatch(committed.batchId);
      expect(core.listSpaces().find((s) => s.name === "Kitchen Remodel")).toBeUndefined();
      core.redoBatch(committed.batchId);
      expect(core.listSpaces().find((s) => s.name === "Kitchen Remodel")).toBeTruthy();

      // Reopening and finishing an undated item later DOES count in Metrics!
      if (undatedDone) {
        core.updateItem(undatedDone.id, { completedAt: null });
        core.updateItem(undatedDone.id, { completedAt: "2026-12-28T11:00:00.000Z" });
        const afterRecomplete = core.getMetricsSummary({ days: 7, dateKey: "2026-12-28" });
        expect(afterRecomplete.total.itemsDone).toBe(1);
      }
    } finally {
      core.close();
    }
  });
});

describe("Linear CSV importer (#60)", () => {
  const linearCsv = [
    "ID,Team,Title,Description,Status,Estimate,Priority,Project,Creator,Assignee,Labels,Cycle Name,Cycle Start,Cycle End,Created,Completed,Canceled,Archived,Due Date,Parent issue",
    'WEB-1,Website,Rebuild the pricing page,Full refresh,In Progress,3,High,Relaunch,Alex,Sam,"Design, Frontend",Sprint 4,2027-01-04,2027-01-17,2026-12-01,,,false,2027-01-15,',
    "WEB-2,Website,Check the analytics,,Triage,,Medium,Relaunch,Alex,,Analytics,,,,2026-12-02,,,,,",
    "WEB-3,Website,Try a dark theme,,Canceled,,Low,Relaunch,Alex,,,,,,2026-12-03,,2026-12-10,,,",
    "WEB-4,Website,Fix the footer links,,Done,1,Medium,Relaunch,Alex,,,Sprint 4,2027-01-04,2027-01-17,2026-12-01,2026-12-12T15:00:00.000Z,,,,WEB-1",
    "WEB-5,Website,Verify mobile checkout,,Ready for QA,2,High,Relaunch,Alex,,,,,,2026-12-04,,,,,",
    "WEB-6,Website,Old import script,,Done,,No priority,,Alex,,,,,,2026-11-01,2026-11-05T10:00:00.000Z,,2026-11-10T10:00:00.000Z,,",
  ].join("\n");

  it("detects Linear CSV with ID column, creates Team Space, custom states, cycles, projects, numbers, estimates, archived issues, and reports left-out columns", () => {
    const core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 28, 12, 0, 0),
    });
    try {
      const preview = previewWorkspaceImport(core, { format: "auto", content: linearCsv });
      expect(preview.detectedFormat).toBe("linear_csv");
      expect(preview.suggestedSpaceName).toBe("Website");
      expect(preview.counts.spacesToCreate).toBe(1);
      expect(preview.counts.cycles).toBe(1);
      expect(preview.counts.fieldDefinitions).toBe(1);
      expect(preview.fieldNames).toContain("Estimate");
      expect(preview.warnings.some((w) => w.includes("Created dates"))).toBe(true);
      expect(
        preview.sampleItems.find((s) => s.title === "WEB-5 Verify mobile checkout")?.statusHint,
      ).toBe("Ready for QA");

      const committed = commitWorkspaceImport(core, { format: "auto", content: linearCsv });
      const space = core.listSpaces().find((s) => s.name === "Website");
      expect(space).toBeTruthy();
      if (!space) return;

      const statuses = core.listStatuses(space.id);
      expect(statuses.some((s) => s.name === "Ready for QA")).toBe(true);
      const statusById = new Map(statuses.map((s) => [s.id, s]));

      const cycles = core.listCyclesWithProgress(space.id);
      expect(cycles).toHaveLength(1);
      expect(cycles[0]?.cycle.name).toBe("Sprint 4");
      expect(cycles[0]?.cycle.startDate).toBe("2027-01-04");
      expect(cycles[0]?.cycle.endDate).toBe("2027-01-17");

      const items = core.listItems({
        spaceId: space.id,
        includeCompleted: true,
        includeArchived: true,
      });
      const labels = core.listLabels({ spaceId: space.id });
      const labelNameById = new Map(labels.map((l) => [l.id, l.name]));

      // Issue number prepended & searchable
      const pricing = items.find((i) => i.title === "WEB-1 Rebuild the pricing page");
      expect(pricing).toBeTruthy();
      expect(statusById.get(pricing?.statusId ?? "")?.group).toBe("in_progress");
      expect(pricing?.cycleId).toBe(cycles[0]?.cycle.id);
      expect(pricing?.labelIds.map((id) => labelNameById.get(id)).sort()).toEqual([
        "Design",
        "Frontend",
        "Relaunch",
      ]);
      expect(pricing?.fields.estimate).toBe(3);
      expect(
        core.search("WEB-1").some((hit) => hit.title === "WEB-1 Rebuild the pricing page"),
      ).toBe(true);

      // Sub-issue links to parent via WEB-1 identifier
      const footer = items.find((i) => i.title === "WEB-4 Fix the footer links");
      expect(footer?.parentId).toBe(pricing?.id);
      expect(footer?.completedAt).toBe("2026-12-12T15:00:00.000Z");

      // Canceled issue stays Canceled
      const darkTheme = items.find((i) => i.title === "WEB-3 Try a dark theme");
      expect(statusById.get(darkTheme?.statusId ?? "")?.group).toBe("canceled");
      expect(darkTheme?.archivedAt).toBeNull();

      // Unknown state became a real status in the new Space
      const qa = items.find((i) => i.title === "WEB-5 Verify mobile checkout");
      expect(statusById.get(qa?.statusId ?? "")?.name).toBe("Ready for QA");

      // Archived issue comes in archived
      const oldScript = items.find((i) => i.title === "WEB-6 Old import script");
      expect(oldScript?.archivedAt).toBe("2026-11-10T10:00:00.000Z");

      // Full atomic Undo takes everything back
      core.undoBatch(committed.batchId);
      expect(core.listSpaces().find((s) => s.name === "Website")).toBeUndefined();
    } finally {
      core.close();
    }
  });

  it("never silently reopens canceled issues when importing without a Space and restores Canceled if moved to a Space later", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const preview = previewWorkspaceImport(core, {
        format: "auto",
        content: linearCsv,
        targetSpaceId: null,
      });
      expect(preview.warnings.some((w) => w.includes("canceled item can't stay Canceled"))).toBe(
        true,
      );
      expect(preview.warnings.some((w) => w.includes("Without a Space"))).toBe(true);
      expect(
        preview.sampleItems.find((s) => s.title === "WEB-3 Try a dark theme")?.statusHint,
      ).toBe("Archived");

      commitWorkspaceImport(core, {
        format: "auto",
        content: linearCsv,
        targetSpaceId: null,
      });

      // Open items list MUST NOT include the canceled issue!
      const openItems = core.listItems({ spaceId: null });
      expect(openItems.some((i) => i.title === "WEB-3 Try a dark theme")).toBe(false);

      const allItems = core.listItems({
        spaceId: null,
        includeCompleted: true,
        includeArchived: true,
      });
      const darkTheme = allItems.find((i) => i.title === "WEB-3 Try a dark theme");
      expect(darkTheme).toBeTruthy();
      expect(darkTheme?.archivedAt).toBeTruthy();
      expect(darkTheme?.completedAt).toBeNull();
      expect(darkTheme?.meta.canceledStatusFallback).toBe(true);

      // Moving it into a Space with a Canceled status restores Canceled cleanly!
      if (darkTheme) {
        const dest = core.createSpace({ name: "ArchiveTarget", template: "project" });
        const moved = core.updateItem(darkTheme.id, { spaceId: dest.space.id });
        const destStatus = core.listStatuses(dest.space.id).find((s) => s.id === moved.statusId);
        expect(destStatus?.group).toBe("canceled");
        expect(moved.archivedAt).toBeNull();
      }
    } finally {
      core.close();
    }
  });
});

describe("Calendar .ics yearly repeats, BYSETPOS, cancellations & Trash restore (#40)", () => {
  it("expands FREQ=YEARLY (birthdays, BYMONTH/BYMONTHDAY, nth-weekday, INTERVAL) and MONTHLY BYSETPOS, and reports unsupported rules by name", () => {
    // Birthday repeating every year since 1995 (fast-forwarded across 30+ years!)
    const birthday = expandIcsEventOccurrences(
      {
        uid: "bday-sam",
        summary: "Sam's birthday",
        description: "",
        location: "",
        dateKey: "1995-01-05",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=YEARLY",
      },
      "2026-12-23",
      "2027-01-23",
    );
    expect(birthday.map((o) => o.dateKey)).toEqual(["2027-01-05"]);

    // New Year's Day with explicit BYMONTH and BYMONTHDAY
    const newYears = expandIcsEventOccurrences(
      {
        uid: "nyd",
        summary: "New Year's Day",
        description: "",
        location: "",
        dateKey: "2020-01-01",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=1",
      },
      "2026-12-23",
      "2027-01-23",
    );
    expect(newYears.map((o) => o.dateKey)).toEqual(["2027-01-01"]);

    // Yearly nth-weekday (US Thanksgiving: 4th Thursday of November; Memorial Day: last Monday of May)
    const thanksgiving = expandIcsEventOccurrences(
      {
        uid: "thanksgiving",
        summary: "Thanksgiving",
        description: "",
        location: "",
        dateKey: "2020-11-26",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH",
      },
      "2026-11-01",
      "2027-11-30",
    );
    expect(thanksgiving.map((o) => o.dateKey)).toEqual(["2026-11-26", "2027-11-25"]);

    const memorialDay = expandIcsEventOccurrences(
      {
        uid: "memorial",
        summary: "Memorial Day",
        description: "",
        location: "",
        dateKey: "2020-05-25",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=YEARLY;BYMONTH=5;BYDAY=-1MO",
      },
      "2027-05-01",
      "2027-05-31",
    );
    expect(memorialDay.map((o) => o.dateKey)).toEqual(["2027-05-31"]);

    // Monthly first & last weekday via BYSETPOS
    const firstWeekday = expandIcsEventOccurrences(
      {
        uid: "first-wd",
        summary: "Monthly kickoff",
        description: "",
        location: "",
        dateKey: "2026-01-01",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1",
      },
      "2026-12-23",
      "2027-02-05",
    );
    // Jan 1 2027 is Friday; Feb 1 2027 is Monday
    expect(firstWeekday.map((o) => o.dateKey)).toEqual(["2027-01-01", "2027-02-01"]);

    const lastWeekday = expandIcsEventOccurrences(
      {
        uid: "last-wd",
        summary: "Send the invoice",
        description: "",
        location: "",
        dateKey: "2026-01-01",
        startTimeLabel: null,
        allDay: true,
        rrule: "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      },
      "2026-12-23",
      "2027-01-23",
    );
    expect(lastWeekday.map((o) => o.dateKey)).toEqual(["2026-12-31"]);

    // Truly unsupported RRULE reports unsupportedRrule: true and names the event in syncIcsToCore
    const unsupportedDetail = expandIcsEventOccurrencesDetailed(
      {
        uid: "hourly-1",
        summary: "Hourly ping",
        description: "",
        location: "",
        dateKey: "2026-12-28",
        startTimeLabel: "09:00",
        allDay: false,
        rrule: "FREQ=HOURLY;INTERVAL=2",
      },
      "2026-12-23",
      "2027-01-23",
    );
    expect(unsupportedDetail.unsupportedRrule).toBe(true);
    expect(unsupportedDetail.occurrences).toEqual([]);

    const core = new B4WorkCore(":memory:", {
      clock: () => new Date(2026, 11, 24, 10, 0, 0),
    });
    try {
      const ics = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:bday-sam",
        "DTSTART;VALUE=DATE:19950105",
        "RRULE:FREQ=YEARLY",
        "SUMMARY:Sam's birthday",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:hourly-ping",
        "DTSTART:20261228T090000",
        "RRULE:FREQ=HOURLY;INTERVAL=2",
        "SUMMARY:Hourly ping",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      const res = syncIcsToCore(core, {
        icsText: ics,
        fromDateKey: "2026-12-23",
        toDateKey: "2027-01-23",
      });
      expect(res.created).toBe(1);
      expect(res.unsupportedEvents).toEqual(["Hourly ping"]);
      expect(core.listItems().map((i) => `${i.scheduledFor} ${i.title}`)).toEqual([
        "2027-01-05 Sam's birthday",
      ]);
    } finally {
      core.close();
    }
  });

  it("moves whole canceled events, EXDATEs, shortened UNTIL occurrences, and events deleted from the same named calendar to Trash (with Undo)", () => {
    const core = new B4WorkCore(":memory:", {
      clock: () => new Date(2027, 0, 1, 9, 0, 0),
    });
    try {
      const sp = core.createSpace({ name: "Cal", template: "project" });

      // Import from "Work" calendar + an event from "Personal" calendar
      const workCal1 = [
        "BEGIN:VCALENDAR",
        "X-WR-CALNAME:Work",
        "BEGIN:VEVENT",
        "UID:all-hands",
        "DTSTART:20270106T100000",
        "SUMMARY:All Hands",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:lunch-chat",
        "DTSTART:20270107T120000",
        "SUMMARY:Lunch Chat",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:weekly-sync",
        "DTSTART:20270104T090000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270125",
        "SUMMARY:Weekly Sync",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      const personalCal = [
        "BEGIN:VCALENDAR",
        "X-WR-CALNAME:Personal",
        "BEGIN:VEVENT",
        "UID:dentist",
        "DTSTART:20270108T150000",
        "SUMMARY:Dentist",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      const s1 = syncIcsToCore(core, {
        icsText: workCal1,
        spaceId: sp.space.id,
        fromDateKey: "2027-01-01",
        toDateKey: "2027-01-31",
      });
      expect(s1.created).toBe(6); // All Hands, Lunch Chat, Weekly Sync x4 (Jan 4, 11, 18, 25)
      syncIcsToCore(core, {
        icsText: personalCal,
        spaceId: sp.space.id,
        fromDateKey: "2027-01-01",
        toDateKey: "2027-01-31",
      });

      // Now update "Work":
      // - All Hands has STATUS:CANCELLED (whole event canceled!)
      // - Lunch Chat was deleted completely from Work calendar
      // - Weekly Sync has EXDATE:20270111 AND shortened UNTIL=20270118 (drops Jan 11 and Jan 25!)
      const workCal2 = [
        "BEGIN:VCALENDAR",
        "X-WR-CALNAME:Work",
        "BEGIN:VEVENT",
        "UID:all-hands",
        "DTSTART:20270106T100000",
        "STATUS:CANCELLED",
        "SUMMARY:All Hands",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:weekly-sync",
        "DTSTART:20270104T090000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118",
        "EXDATE:20270111T090000",
        "SUMMARY:Weekly Sync",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      const s2 = syncIcsToCore(core, {
        icsText: workCal2,
        spaceId: sp.space.id,
        fromDateKey: "2027-01-01",
        toDateKey: "2027-01-31",
      });
      expect(s2.removed).toBe(4); // All Hands, Lunch Chat, Weekly Sync Jan 11, Weekly Sync Jan 25
      expect(s2.batchId).toBeTruthy();

      const remaining = core
        .listItems({ spaceId: sp.space.id })
        .map((i) => `${i.scheduledFor} ${i.title}`)
        .sort();
      // Dentist from "Personal" calendar stays untouched!
      expect(remaining).toEqual([
        "2027-01-04 09:00 Weekly Sync",
        "2027-01-08 15:00 Dentist",
        "2027-01-18 09:00 Weekly Sync",
      ]);

      // Undo of s2 brings all 4 removed events right back!
      if (s2.batchId) core.undoBatch(s2.batchId);
      expect(core.listItems({ spaceId: sp.space.id })).toHaveLength(7);
    } finally {
      core.close();
    }
  });

  it("restores a calendar-canceled occurrence from Trash when a later import shows it active again, while keeping human-deleted items in Trash (#40 comment)", () => {
    const core = new B4WorkCore(":memory:", {
      clock: () => new Date(2027, 0, 1, 9, 0, 0),
    });
    try {
      const sp = core.createSpace({ name: "Wellness", template: "project" });
      const yogaFull = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:yoga-weekly",
        "DTSTART:20270104T080000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118",
        "SUMMARY:Yoga",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      const yogaJan11Canceled = [
        "BEGIN:VCALENDAR",
        "BEGIN:VEVENT",
        "UID:yoga-weekly",
        "DTSTART:20270104T080000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270118",
        "SUMMARY:Yoga",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:yoga-weekly",
        "RECURRENCE-ID:20270111T080000",
        "DTSTART:20270111T080000",
        "STATUS:CANCELLED",
        "SUMMARY:Yoga",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      // 1. Initial sync (human actor, just like HTTP POST /api/connectors/ics/sync!)
      const humanOpts = { actor: { type: "user" as const, id: "local" } };
      syncIcsToCore(
        core,
        {
          icsText: yogaFull,
          spaceId: sp.space.id,
          fromDateKey: "2027-01-01",
          toDateKey: "2027-01-31",
        },
        humanOpts,
      );
      const initialItems = core.listItems({ spaceId: sp.space.id });
      expect(initialItems.map((i) => i.scheduledFor).sort()).toEqual([
        "2027-01-04",
        "2027-01-11",
        "2027-01-18",
      ]);

      // Human deletes Jan 18 manually!
      const jan18 = initialItems.find((i) => i.scheduledFor === "2027-01-18");
      if (!jan18) throw new Error("Expected Jan 18 Yoga");
      core.deleteItem(jan18.id, humanOpts);

      // 2. Calendar cancels Jan 11 -> import puts Jan 11 into Trash
      const cancelRes = syncIcsToCore(
        core,
        {
          icsText: yogaJan11Canceled,
          spaceId: sp.space.id,
          fromDateKey: "2027-01-01",
          toDateKey: "2027-01-31",
        },
        humanOpts,
      );
      expect(cancelRes.removed).toBe(1);
      expect(core.listItems({ spaceId: sp.space.id }).map((i) => i.scheduledFor)).toEqual([
        "2027-01-04",
      ]);

      // 3. Cancel is taken back -> Jan 11 COMES BACK from Trash, while human-deleted Jan 18 STAYS in Trash!
      const uncancelRes = syncIcsToCore(
        core,
        {
          icsText: yogaFull,
          spaceId: sp.space.id,
          fromDateKey: "2027-01-01",
          toDateKey: "2027-01-31",
        },
        humanOpts,
      );
      expect(uncancelRes.updated).toBe(1);
      expect(uncancelRes.batchId).toBeTruthy();
      expect(
        core
          .listItems({ spaceId: sp.space.id })
          .map((i) => i.scheduledFor)
          .sort(),
      ).toEqual(["2027-01-04", "2027-01-11"]);

      // 4. Undoing the un-cancel batch puts Jan 11 back into Trash cleanly
      if (uncancelRes.batchId) core.undoBatch(uncancelRes.batchId);
      expect(core.listItems({ spaceId: sp.space.id }).map((i) => i.scheduledFor)).toEqual([
        "2027-01-04",
      ]);

      // 5. If a person manually restores Jan 11 from Trash and THEN deletes it themselves,
      //    a future import MUST leave it in Trash!
      const jan11Trashed = core
        .listTrash({ entityType: "item" })
        .find((t) => t.title.includes("Yoga") && t.id !== jan18.id);
      if (!jan11Trashed) throw new Error("Expected Jan 11 in Trash");
      core.restoreFromTrash({ entityType: "item", id: jan11Trashed.id }, humanOpts);
      core.deleteItem(jan11Trashed.id, humanOpts);

      const afterHumanDelete = syncIcsToCore(
        core,
        {
          icsText: yogaFull,
          spaceId: sp.space.id,
          fromDateKey: "2027-01-01",
          toDateKey: "2027-01-31",
        },
        humanOpts,
      );
      expect(afterHumanDelete.updated).toBe(0);
      expect(core.listItems({ spaceId: sp.space.id }).map((i) => i.scheduledFor)).toEqual([
        "2027-01-04",
      ]);
    } finally {
      core.close();
    }
  });
});

describe("ICS quote-aware parsing, Windows/Outlook/VTIMEZONE timezones & cross-TZ/DST RRULEs", () => {
  it("maps every entry in WINDOWS_TZ_TO_IANA and OUTLOOK_DISPLAY_TZ_TO_IANA to a valid IANA zone", () => {
    for (const [win, iana] of WINDOWS_TZ_TO_IANA.entries()) {
      expect(isValidIanaTimeZone(iana), `Windows TZ "${win}" -> "${iana}"`).toBe(true);
    }
    for (const [display, iana] of OUTLOOK_DISPLAY_TZ_TO_IANA.entries()) {
      expect(isValidIanaTimeZone(iana), `Outlook TZ "${display}" -> "${iana}"`).toBe(true);
    }
  });

  it("parses quoted TZIDs with colons (Outlook/Exchange), ALTREP URLs with colons/semicolons, Windows TZIDs, and VTIMEZONE TZOFFSETTO fallbacks", () => {
    // Direct quote-aware RFC 5545 §3.2 content-line checks
    const outlookLine = parseIcsContentLine(
      'DTSTART;TZID="(UTC-05:00) Eastern Time (US & Canada)":20270110T090000',
    );
    expect(outlookLine?.name).toBe("DTSTART");
    expect(outlookLine?.params.get("TZID")).toBe("(UTC-05:00) Eastern Time (US & Canada)");
    expect(outlookLine?.value).toBe("20270110T090000");

    const altrepLine = parseIcsContentLine(
      'DESCRIPTION;ALTREP="https://example.com/notes/1;part=2":Quarterly review\\; slides attached',
    );
    expect(altrepLine?.name).toBe("DESCRIPTION");
    expect(altrepLine?.params.get("ALTREP")).toBe("https://example.com/notes/1;part=2");
    expect(altrepLine?.value).toBe("Quarterly review\\; slides attached");

    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      // 1. Outlook/Exchange display TZID with colon inside quotes + ALTREP URLs on SUMMARY/DESCRIPTION/LOCATION
      "BEGIN:VEVENT",
      "UID:outlook-eastern",
      'DTSTART;TZID="(UTC-05:00) Eastern Time (US & Canada)":20270110T090000',
      'DTEND;TZID="(UTC-05:00) Eastern Time (US & Canada)":20270110T103000',
      'SUMMARY;ALTREP="https://example.com/events/42;v=1":Quarterly Review',
      'DESCRIPTION;ALTREP="cid:part1.0001@example.org";LANGUAGE=en-US:Bring slides\\; Q1 plan',
      'LOCATION;ALTREP="https://maps.example.com/?q=1:2;3":Room 4B',
      "END:VEVENT",
      // 2. Windows TZIDs across winter & summer DST
      "BEGIN:VEVENT",
      "UID:win-eastern-summer",
      'DTSTART;TZID="Eastern Standard Time":20270715T090000',
      'DTEND;TZID="Eastern Standard Time":20270715T100000',
      "SUMMARY:Summer Eastern Sync",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:win-india",
      "DTSTART;TZID=India Standard Time:20270115T090000",
      "DURATION:PT45M",
      "SUMMARY:Bengaluru Standup",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:win-weurope-summer",
      "DTSTART;TZID=W. Europe Standard Time:20270715T090000",
      "SUMMARY:Berlin Call",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:win-tokyo",
      "DTSTART;TZID=Tokyo Standard Time:20270115T090000",
      "SUMMARY:Tokyo Kickoff",
      "END:VEVENT",
      // 3. Unknown custom TZID backed by VTIMEZONE (placed AFTER VEVENTs!) with STANDARD + DAYLIGHT rules
      "BEGIN:VEVENT",
      "UID:custom-vtz-fixed",
      "DTSTART;TZID=Custom/Fixed-Plus545:20270115T120000",
      "SUMMARY:Custom Fixed Zone",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:custom-vtz-dst-winter",
      "DTSTART;TZID=Custom/Eastern-Rule:20270115T090000",
      "SUMMARY:Custom Rule Winter",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:custom-vtz-dst-summer",
      "DTSTART;TZID=Custom/Eastern-Rule:20270715T090000",
      "SUMMARY:Custom Rule Summer",
      "END:VEVENT",
      // 4. Unmapped (UTC+03:30) display name without VTIMEZONE -> fixed offset fallback
      "BEGIN:VEVENT",
      "UID:unmapped-utc-offset",
      'DTSTART;TZID="(UTC+03:30) Custom Unmapped City":20270115T100000',
      "SUMMARY:Unmapped Offset Meeting",
      "END:VEVENT",
      "BEGIN:VTIMEZONE",
      "TZID:Custom/Fixed-Plus545",
      "BEGIN:STANDARD",
      "DTSTART:19700101T000000",
      "TZOFFSETFROM:+0545",
      "TZOFFSETTO:+0545",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VTIMEZONE",
      "TZID:Custom/Eastern-Rule",
      "BEGIN:STANDARD",
      "DTSTART:19701101T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
      "TZOFFSETFROM:-0400",
      "TZOFFSETTO:-0500",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:19700308T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
      "TZOFFSETFROM:-0500",
      "TZOFFSETTO:-0400",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
      "END:VCALENDAR",
    ].join("\r\n");

    withTimeZone("UTC", () => {
      const parsed = parseIcsEvents(ics);
      const byUid = new Map(parsed.map((e) => [e.uid, e]));

      expect(byUid.get("outlook-eastern")).toMatchObject({
        summary: "Quarterly Review",
        description: "Bring slides; Q1 plan",
        location: "Room 4B",
        dateKey: "2027-01-10",
        startTimeLabel: "14:00",
        endTimeLabel: "15:30",
        durationMinutes: 90,
      });
      expect(byUid.get("win-eastern-summer")).toMatchObject({
        dateKey: "2027-07-15",
        startTimeLabel: "13:00", // EDT = UTC-4 in July!
        endTimeLabel: "14:00",
        durationMinutes: 60,
      });
      expect(byUid.get("win-india")).toMatchObject({
        dateKey: "2027-01-15",
        startTimeLabel: "03:30", // IST = UTC+5:30
        endTimeLabel: "04:15",
        durationMinutes: 45,
      });
      expect(byUid.get("win-weurope-summer")).toMatchObject({
        dateKey: "2027-07-15",
        startTimeLabel: "07:00", // CEST = UTC+2
      });
      expect(byUid.get("win-tokyo")).toMatchObject({
        dateKey: "2027-01-15",
        startTimeLabel: "00:00", // JST = UTC+9
      });
      expect(byUid.get("custom-vtz-fixed")).toMatchObject({
        dateKey: "2027-01-15",
        startTimeLabel: "06:15", // 12:00 - 05:45
      });
      expect(byUid.get("custom-vtz-dst-winter")).toMatchObject({
        dateKey: "2027-01-15",
        startTimeLabel: "14:00", // -05:00 in January
      });
      expect(byUid.get("custom-vtz-dst-summer")).toMatchObject({
        dateKey: "2027-07-15",
        startTimeLabel: "13:00", // -04:00 in July
      });
      expect(byUid.get("unmapped-utc-offset")).toMatchObject({
        dateKey: "2027-01-15",
        startTimeLabel: "06:30", // 10:00 - 03:30
      });

      // parseIcsInvitation also uses quote-aware parsing & Outlook/Windows TZ resolution
      const invite = parseIcsInvitation(
        [
          "BEGIN:VCALENDAR",
          "METHOD:REQUEST",
          "BEGIN:VEVENT",
          'DTSTART;TZID="(UTC-05:00) Eastern Time (US & Canada)":20270110T090000',
          'DTEND;TZID="(UTC-05:00) Eastern Time (US & Canada)":20270110T100000',
          'SUMMARY;ALTREP="https://example.com/inv":Design Review',
          'LOCATION;ALTREP="https://maps.example.com/x:y":Studio A',
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
      );
      expect(invite).toMatchObject({
        dateKey: "2027-01-10",
        startTimeLabel: "14:00",
        endTimeLabel: "15:00",
        summary: "Design Review",
        location: "Studio A",
        canceled: false,
      });
    });

    // Also verify Outlook Eastern Time imported from America/Los_Angeles (09:00 EST -> 06:00 PST)
    withTimeZone("America/Los_Angeles", () => {
      const parsed = parseIcsEvents(ics);
      const outlook = parsed.find((e) => e.uid === "outlook-eastern");
      expect(outlook).toMatchObject({
        dateKey: "2027-01-10",
        startTimeLabel: "06:00",
        endTimeLabel: "07:30",
      });
    });
  });

  it("expands RRULE BYDAY/UNTIL/EXDATE/RECURRENCE-ID in the source timezone so cross-TZ meetings never shift by a day", () => {
    // Tue 09:00 Asia/Tokyo = 00:00 UTC = Mon 16:00 America/Los_Angeles (PST)
    const tokyoWeeklyIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:tokyo-tue-sync",
      "DTSTART;TZID=Asia/Tokyo:20270105T090000",
      "DTEND;TZID=Asia/Tokyo:20270105T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3",
      "SUMMARY:Tokyo Tuesday Sync",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    withTimeZone("America/Los_Angeles", () => {
      const [ev] = parseIcsEvents(tokyoWeeklyIcs);
      expect(ev).toBeTruthy();
      if (!ev) return;

      const occs = expandIcsEventOccurrences(ev, "2027-01-01", "2027-01-31");
      // Must land on MONDAYS in Los Angeles (Jan 4, 11, 18) at 16:00–17:00 PST, NOT Tuesdays!
      expect(
        occs.map((o) => ({
          dateKey: o.dateKey,
          start: o.startTimeLabel,
          end: o.endTimeLabel,
          dur: o.durationMinutes,
        })),
      ).toEqual([
        { dateKey: "2027-01-04", start: "16:00", end: "17:00", dur: 60 },
        { dateKey: "2027-01-11", start: "16:00", end: "17:00", dur: 60 },
        { dateKey: "2027-01-18", start: "16:00", end: "17:00", dur: 60 },
      ]);

      // UNTIL evaluated at exact UTC instant: 20270112T000000Z includes Jan 12 JST (= Jan 11 PST),
      // while 20270111T235959Z stops strictly before it!
      const untilInclusive = expandIcsEventOccurrences(
        { ...ev, rrule: "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270112T000000Z" },
        "2027-01-01",
        "2027-01-31",
      );
      expect(untilInclusive.map((o) => o.dateKey)).toEqual(["2027-01-04", "2027-01-11"]);

      const untilOneSecBefore = expandIcsEventOccurrences(
        { ...ev, rrule: "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270111T235959Z" },
        "2027-01-01",
        "2027-01-31",
      );
      expect(untilOneSecBefore.map((o) => o.dateKey)).toEqual(["2027-01-04"]);

      // EXDATE (timed in Asia/Tokyo) + RECURRENCE-ID override in syncIcsToCore
      const tokyoWithExAndOverride = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:tokyo-ex-override",
        "DTSTART;TZID=Asia/Tokyo:20270105T090000",
        "DTEND;TZID=Asia/Tokyo:20270105T100000",
        "RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=3",
        "EXDATE;TZID=Asia/Tokyo:20270112T090000",
        "SUMMARY:Tokyo Sync",
        "END:VEVENT",
        "BEGIN:VEVENT",
        "UID:tokyo-ex-override",
        "RECURRENCE-ID;TZID=Asia/Tokyo:20270119T090000",
        "DTSTART;TZID=Asia/Tokyo:20270119T110000",
        "DTEND;TZID=Asia/Tokyo:20270119T120000",
        "SUMMARY:Tokyo Sync (Late)",
        "END:VEVENT",
        // Date-only EXDATE on a DAILY cross-TZ event suppresses ONLY that source day (Jan 12 JST = Jan 11 PST),
        // never accidentally dropping Jan 13 JST (= Jan 12 PST)!
        "BEGIN:VEVENT",
        "UID:tokyo-daily-date-exdate",
        "DTSTART;TZID=Asia/Tokyo:20270111T090000",
        "DTEND;TZID=Asia/Tokyo:20270111T093000",
        "RRULE:FREQ=DAILY;COUNT=3",
        "EXDATE;VALUE=DATE:20270112",
        "SUMMARY:Tokyo Daily",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");

      const core = new B4WorkCore(":memory:", {
        clock: () => new Date(2027, 0, 1, 9, 0, 0),
      });
      try {
        syncIcsToCore(core, {
          icsText: tokyoWithExAndOverride,
          fromDateKey: "2027-01-01",
          toDateKey: "2027-01-31",
        });
        const items = core
          .listItems()
          .map((i) => `${i.scheduledFor} ${i.title}`)
          .sort();
        expect(items).toEqual([
          "2027-01-04 16:00 Tokyo Sync",
          "2027-01-10 16:00 Tokyo Daily",
          "2027-01-12 16:00 Tokyo Daily",
          "2027-01-18 18:00 Tokyo Sync (Late)",
        ]);
      } finally {
        core.close();
      }
    });
  });

  it("shifts recurring occurrence times cleanly across DST transitions with zero 1-hour drift and preserves duration", () => {
    // America/New_York springs forward on Sun 2027-03-14 and falls back on Sun 2027-11-07.
    const nySpringIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:ny-spring-dst",
      "DTSTART;TZID=America/New_York:20270308T090000",
      "DTEND;TZID=America/New_York:20270308T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4",
      "SUMMARY:NYC Monday Standup",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    // Viewed from UTC: Mar 8 is 14:00 UTC (EST), Mar 15/22/29 are 13:00 UTC (EDT)!
    withTimeZone("UTC", () => {
      const [ev] = parseIcsEvents(nySpringIcs);
      expect(ev).toBeTruthy();
      if (!ev) return;
      const occs = expandIcsEventOccurrences(ev, "2027-03-01", "2027-04-05");
      expect(
        occs.map((o) => ({
          dateKey: o.dateKey,
          start: o.startTimeLabel,
          end: o.endTimeLabel,
          dur: o.durationMinutes,
        })),
      ).toEqual([
        { dateKey: "2027-03-08", start: "14:00", end: "15:00", dur: 60 },
        { dateKey: "2027-03-15", start: "13:00", end: "14:00", dur: 60 },
        { dateKey: "2027-03-22", start: "13:00", end: "14:00", dur: 60 },
        { dateKey: "2027-03-29", start: "13:00", end: "14:00", dur: 60 },
      ]);
    });

    // Viewed from Europe/London (UK springs forward Mar 28): 14:00 -> 13:00 -> 13:00 -> 14:00!
    withTimeZone("Europe/London", () => {
      const [ev] = parseIcsEvents(nySpringIcs);
      expect(ev).toBeTruthy();
      if (!ev) return;
      const occs = expandIcsEventOccurrences(ev, "2027-03-01", "2027-04-05");
      expect(occs.map((o) => `${o.dateKey} ${o.startTimeLabel}-${o.endTimeLabel}`)).toEqual([
        "2027-03-08 14:00-15:00",
        "2027-03-15 13:00-14:00",
        "2027-03-22 13:00-14:00",
        "2027-03-29 14:00-15:00",
      ]);
    });

    // Viewed from America/New_York with a UTC recurring event (14:00Z = 09:00 EST -> 10:00 EDT)
    const utcSpringIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:utc-spring-dst",
      "DTSTART:20270308T140000Z",
      "DURATION:PT1H",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2",
      "SUMMARY:UTC Ops Call",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    withTimeZone("America/New_York", () => {
      const [ev] = parseIcsEvents(utcSpringIcs);
      expect(ev).toBeTruthy();
      if (!ev) return;
      const occs = expandIcsEventOccurrences(ev, "2027-03-01", "2027-03-31");
      expect(
        occs.map((o) => ({
          dateKey: o.dateKey,
          start: o.startTimeLabel,
          end: o.endTimeLabel,
          dur: o.durationMinutes,
        })),
      ).toEqual([
        { dateKey: "2027-03-08", start: "09:00", end: "10:00", dur: 60 },
        { dateKey: "2027-03-15", start: "10:00", end: "11:00", dur: 60 },
      ]);
    });

    // Fall-back in America/New_York (Nov 7, 2027) viewed from UTC: 13:00 EDT -> 14:00 EST
    const nyFallIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:ny-fall-dst",
      "DTSTART;TZID=America/New_York:20271101T090000",
      "DTEND;TZID=America/New_York:20271101T100000",
      "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2",
      "SUMMARY:NYC Fall Standup",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    withTimeZone("UTC", () => {
      const [ev] = parseIcsEvents(nyFallIcs);
      expect(ev).toBeTruthy();
      if (!ev) return;
      const occs = expandIcsEventOccurrences(ev, "2027-11-01", "2027-11-15");
      expect(
        occs.map((o) => ({
          dateKey: o.dateKey,
          start: o.startTimeLabel,
          end: o.endTimeLabel,
          dur: o.durationMinutes,
        })),
      ).toEqual([
        { dateKey: "2027-11-01", start: "13:00", end: "14:00", dur: 60 },
        { dateKey: "2027-11-08", start: "14:00", end: "15:00", dur: 60 },
      ]);
    });
  });
});
