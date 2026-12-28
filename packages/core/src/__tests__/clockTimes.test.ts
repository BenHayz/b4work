import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport, buildWorkspaceMarkdownExport } from "../backup.ts";
import { parseIcsEvents, syncIcsToCore } from "../connectors.ts";
import { commitWorkspaceImport } from "../importer.ts";
import { exportVaultMirror, importVaultMirror } from "../mirror.ts";

describe("Clock times on items (#122)", () => {
  it("supports startTime and scheduledFor YYYY-MM-DDTHH:MM across CRUD, day moves, rollover, Undo/Redo, History, recurrence, duplicate, JSON export/import, Vault Mirror, and proposals", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const health = core.createSpace({ name: "Health", template: "life_area" });

      // Create via scheduledFor with local clock time
      const dentist = core.createItem({
        spaceId: health.space.id,
        title: "Dentist",
        scheduledFor: "2026-12-28T14:30",
        estimatedMinutes: 45,
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });
      expect(dentist.scheduledFor).toBe("2026-12-28");
      expect(dentist.meta.startTime).toBe("14:30");
      expect(dentist.daySlot).toBeNull();

      // Single-digit hour normalizes to zero-padded HH:MM; invalid times are refused
      const train = core.createItem({
        spaceId: health.space.id,
        title: "Train to Lyon",
        scheduledFor: "2026-12-28",
        startTime: "9:05",
      });
      expect(train.meta.startTime).toBe("09:05");
      expect(() =>
        core.createItem({ title: "Bad time", scheduledFor: "2026-12-28T25:00" }),
      ).toThrowError(/valid date/i);
      expect(() => core.createItem({ title: "Bad startTime", startTime: "14:60" })).toThrowError(
        /24-hour time/i,
      );

      // Moving to another day or rolling over keeps meta.startTime intact
      const moved = core.updateItem(dentist.id, { scheduledFor: "2026-12-29" });
      expect(moved.scheduledFor).toBe("2026-12-29");
      expect(moved.meta.startTime).toBe("14:30");

      const rolled = core.rolloverItem({
        id: dentist.id,
        action: "tomorrow",
        dateKey: "2026-12-30",
      });
      expect(rolled.scheduledFor).toBe("2026-12-31");
      expect(rolled.meta.startTime).toBe("14:30");

      // Setting a new clock time clears an earlier daySlot override, records History Time diff, and Undo/Redo restores both
      core.updateItem(dentist.id, { daySlot: "morning" });
      const retimed = core.updateItem(dentist.id, { startTime: "16:15" });
      expect(retimed.meta.startTime).toBe("16:15");
      expect(retimed.daySlot).toBeNull();

      const timeline = core.listHistory({ entityType: "item", limit: 5 });
      const retimeEntry = timeline.find((e) => e.entityId === dentist.id);
      expect(retimeEntry?.changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: "startTime",
            label: "Time",
            before: "14:30",
            after: "16:15",
          }),
          expect.objectContaining({
            field: "daySlot",
            label: "Time of day",
            before: "Morning",
            after: null,
          }),
        ]),
      );

      core.undoLatestUserAction();
      const afterUndo = core.getItem(dentist.id);
      expect(afterUndo?.meta.startTime).toBe("14:30");
      expect(afterUndo?.daySlot).toBe("morning");

      core.redoLatestUserAction();
      const afterRedo = core.getItem(dentist.id);
      expect(afterRedo?.meta.startTime).toBe("16:15");
      expect(afterRedo?.daySlot).toBeNull();

      // Skipping a repeating occurrence preserves startTime
      const skipped = core.skipRecurringOccurrence(dentist.id);
      expect(skipped.scheduledFor).toBe("2027-01-31");
      expect(skipped.meta.startTime).toBe("16:15");

      // Subtask with a clock time + completing repeating item spawns next occurrence keeping both times
      const prep = core.createItem({
        spaceId: health.space.id,
        parentId: dentist.id,
        title: "Leave for clinic",
        scheduledFor: "2027-01-31T15:45",
      });
      expect(prep.meta.startTime).toBe("15:45");

      const doneStatus = health.statuses.find((s) => s.group === "done");
      if (!doneStatus) throw new Error("Expected done status");
      core.updateItem(dentist.id, { statusId: doneStatus.id });
      const spawned = core
        .listItems({ spaceId: health.space.id, includeCompleted: true })
        .find((it) => it.meta.spawnedFromItemId === dentist.id && !it.completedAt);
      if (!spawned) throw new Error("Expected spawned recurring item");
      expect(spawned.meta.startTime).toBe("16:15");
      const spawnedSub = core.listSubtasks(spawned.id)[0];
      expect(spawnedSub?.meta.startTime).toBe("15:45");

      // Duplicate preserves startTime (and allows overriding via scheduledFor with time)
      const dup = core.duplicateItem({ id: spawned.id, includeSubtasks: true });
      expect(dup.item.meta.startTime).toBe("16:15");
      const dupOverride = core.duplicateItem({
        id: spawned.id,
        includeSubtasks: true,
        scheduledFor: "2027-03-02T10:00",
      });
      expect(dupOverride.item.scheduledFor).toBe("2027-03-02");
      expect(dupOverride.item.meta.startTime).toBe("10:00");

      // Bulk update sets and clears startTime atomically with Undo
      const bulk = core.bulkUpdateItems({
        ids: [spawned.id, dup.item.id],
        patch: { startTime: "11:00" },
      });
      expect(core.getItem(spawned.id)?.meta.startTime).toBe("11:00");
      expect(core.getItem(dup.item.id)?.meta.startTime).toBe("11:00");
      core.undoBatch(bulk.batchId);
      expect(core.getItem(spawned.id)?.meta.startTime).toBe("16:15");

      // Markdown export includes at:HH:MM, and JSON v2 export -> fresh DB import preserves startTime
      const md = buildWorkspaceMarkdownExport(core);
      expect(md).toContain("at:16:15");

      const exportedJson = JSON.stringify(buildWorkspaceJsonExport(core));
      const fresh = new B4WorkCore(":memory:");
      try {
        commitWorkspaceImport(fresh, { format: "b4work_json", content: exportedJson });
        const importedDentist = fresh
          .listItems({ includeCompleted: true })
          .find((it) => it.title === "Dentist" && !it.completedAt);
        expect(importedDentist?.meta.startTime).toBe("16:15");
        const importedSub = fresh
          .listSubtasks(importedDentist?.id ?? "")
          .find((s) => s.title === "Leave for clinic");
        expect(importedSub?.meta.startTime).toBe("15:45");
      } finally {
        fresh.close();
      }

      // Vault Mirror round-trips start_time cleanly
      const vaultDir = mkdtempSync(join(tmpdir(), "b4work-clock-mirror-"));
      try {
        exportVaultMirror(core, vaultDir);
        const filePath = join(
          vaultDir,
          "Spaces",
          "health",
          "Items",
          `train-to-lyon-${train.id.slice(0, 8)}.md`,
        );
        const exported = readFileSync(filePath, "utf8");
        expect(exported).toContain('start_time: "09:05"');
        writeFileSync(filePath, exported.replace('start_time: "09:05"', 'start_time: "08:30"'));
        importVaultMirror(core, vaultDir);
        expect(core.getItem(train.id)?.meta.startTime).toBe("08:30");
      } finally {
        rmSync(vaultDir, { recursive: true, force: true });
      }

      // Proposal previews format scheduledFor + startTime clearly
      const proposal = core.createProposal({
        kind: "item_update",
        commandId: "items.update",
        title: "Reschedule dentist",
        payload: { id: spawned.id, scheduledFor: "2027-03-05T13:45" },
        requestedBy: "planner-agent",
      });
      const diff = core.computeProposalDiffs([proposal])[proposal.id];
      expect(diff?.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: "scheduledFor",
            label: "Scheduled",
            after: "2027-03-05",
          }),
          expect.objectContaining({
            field: "startTime",
            label: "Time",
            before: "16:15",
            after: "13:45",
          }),
        ]),
      );
    } finally {
      core.close();
    }
  });

  it("exports timed items as local VEVENTs in .ics using estimate or 30-minute default, while excluding imported calendar events", () => {
    const refNow = new Date(2026, 11, 27, 12, 0, 0);
    const core = new B4WorkCore(":memory:", { clock: () => refNow });
    try {
      const { space } = core.createSpace({ name: "Personal", template: "life_area" });

      // Default 30-minute duration when no estimate
      const dentist = core.createItem({
        spaceId: space.id,
        title: "Dentist",
        scheduledFor: "2026-12-28T14:30",
      });

      // Explicit 45-minute estimate + repeating projection carries time & duration
      const standup = core.createItem({
        spaceId: space.id,
        title: "Weekly review",
        scheduledFor: "2026-12-28T09:00",
        estimatedMinutes: 45,
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });

      // Late-night item crossing midnight (23:45 + 30m -> next day 00:15)
      core.createItem({
        spaceId: space.id,
        title: "Night call",
        scheduledFor: "2026-12-28T23:45",
      });

      // Untimed item stays all-day VALUE=DATE
      const untimed = core.createItem({
        spaceId: space.id,
        title: "Buy groceries",
        scheduledFor: "2026-12-28",
      });

      // Imported calendar event stays excluded from outbound feed
      syncIcsToCore(core, {
        icsText: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:ext-sync-1@example.com",
          "DTSTART:20261228T110000",
          "DTEND:20261228T113000",
          "SUMMARY:Imported Meeting",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        spaceId: space.id,
        fromDateKey: "2026-12-27",
        toDateKey: "2027-01-05",
      });

      const ics = core.exportCalendarIcs({ now: refNow, summaryOnly: false });
      expect(ics).not.toContain("Imported Meeting");

      // Verify raw RFC 5545 DTSTART/DTEND lines
      expect(ics).toContain("DTSTART:20261228T143000\r\nDTEND:20261228T150000\r\n");
      expect(ics).toContain("DTSTART:20261228T090000\r\nDTEND:20261228T094500\r\n");
      expect(ics).toContain("DTSTART:20270104T090000\r\nDTEND:20270104T094500\r\n");
      expect(ics).toContain("DTSTART:20261228T234500\r\nDTEND:20261229T001500\r\n");
      expect(ics).toContain("DTSTART;VALUE=DATE:20261228\r\nDTEND;VALUE=DATE:20261229\r\n");

      // Parse back with our own RFC 5545 parser to verify round-trip fidelity
      const parsed = parseIcsEvents(ics);
      const parsedDentist = parsed.find((e) => e.uid === `b4work-item-${dentist.id}@local`);
      expect(parsedDentist).toMatchObject({
        summary: "Dentist",
        dateKey: "2026-12-28",
        startTimeLabel: "14:30",
        endTimeLabel: "15:00",
        durationMinutes: 30,
        allDay: false,
      });

      const parsedStandup = parsed.find((e) => e.uid === `b4work-item-${standup.id}@local`);
      expect(parsedStandup).toMatchObject({
        summary: "Weekly review",
        dateKey: "2026-12-28",
        startTimeLabel: "09:00",
        endTimeLabel: "09:45",
        durationMinutes: 45,
        allDay: false,
      });

      const parsedRepeat = parsed.find(
        (e) => e.uid === `b4work-item-${standup.id}-repeat-2027-01-04@local`,
      );
      expect(parsedRepeat).toMatchObject({
        summary: "↻ Weekly review",
        dateKey: "2027-01-04",
        startTimeLabel: "09:00",
        endTimeLabel: "09:45",
        durationMinutes: 45,
        allDay: false,
      });

      const parsedUntimed = parsed.find((e) => e.uid === `b4work-item-${untimed.id}@local`);
      expect(parsedUntimed).toMatchObject({
        summary: "Buy groceries",
        dateKey: "2026-12-28",
        startTimeLabel: null,
        allDay: true,
      });

      // Re-syncing timed and all-day ICS events is idempotent, and timed -> all-day clears startTime
      const allDayIcs = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:ext-sync-1@example.com",
        "DTSTART;VALUE=DATE:20261228",
        "SUMMARY:Imported Meeting",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n");
      const toAllDay = syncIcsToCore(core, {
        icsText: allDayIcs,
        spaceId: space.id,
        fromDateKey: "2026-12-27",
        toDateKey: "2027-01-05",
      });
      expect(toAllDay.created).toBe(0);
      expect(toAllDay.updated).toBe(1);
      const syncedMeeting = core
        .listItems({ spaceId: space.id })
        .find((it) => it.externalRef === "ics:ext-sync-1@example.com");
      expect(syncedMeeting?.meta.startTime).toBeUndefined();
      const unchangedAllDay = syncIcsToCore(core, {
        icsText: allDayIcs,
        spaceId: space.id,
        fromDateKey: "2026-12-27",
        toDateKey: "2027-01-05",
      });
      expect(unchangedAllDay.created).toBe(0);
      expect(unchangedAllDay.updated).toBe(0);
      expect(unchangedAllDay.skipped).toBe(1);
    } finally {
      core.close();
    }
  });
});
