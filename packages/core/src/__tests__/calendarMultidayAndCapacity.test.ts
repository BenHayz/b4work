import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { buildWorkspaceJsonExport } from "../backup.ts";
import { parseIcsEvents, syncIcsToCore } from "../connectors.ts";

describe("calendar multi-day .ics events, ongoing spans, and daily capacity (#106)", () => {
  let core: B4WorkCore;
  let spaceId: string;

  beforeEach(() => {
    core = new B4WorkCore(":memory:", {
      clock: () => new Date("2026-12-25T10:00:00.000Z"),
    });
    spaceId = core.createSpace({ name: "Plans", template: "project" }).space.id;
  });

  afterEach(() => {
    core.close();
  });

  it("parses DTEND and DURATION for multi-day all-day, multi-day timed, ongoing, and single-day timed events", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      // 5-day all-day trip (exclusive DTEND Jan 9 -> inclusive Jan 8)
      "BEGIN:VEVENT",
      "UID:trip-coast@example.com",
      "DTSTART;VALUE=DATE:20270104",
      "DTEND;VALUE=DATE:20270109",
      "SUMMARY:Trip to the coast",
      "END:VEVENT",
      // Two-day timed course (Jan 5 09:00 -> Jan 6 17:00)
      "BEGIN:VEVENT",
      "UID:two-day-course@example.com",
      "DTSTART:20270105T090000",
      "DTEND:20270106T170000",
      "SUMMARY:Two-day course",
      "END:VEVENT",
      // Ongoing all-day holiday (Dec 21 to Dec 28, imported on Dec 25!)
      "BEGIN:VEVENT",
      "UID:ongoing-holiday@example.com",
      "DTSTART;VALUE=DATE:20261221",
      "DTEND;VALUE=DATE:20261229",
      "SUMMARY:Holiday",
      "END:VEVENT",
      // Already-finished past holiday (Dec 15 to Dec 20, imported on Dec 25 -> excluded)
      "BEGIN:VEVENT",
      "UID:past-holiday@example.com",
      "DTSTART;VALUE=DATE:20261215",
      "DTEND;VALUE=DATE:20261221",
      "SUMMARY:Old Trip",
      "END:VEVENT",
      // Single-day timed dentist appointment (9:00 to 11:30 -> 150m estimate)
      "BEGIN:VEVENT",
      "UID:dentist@example.com",
      "DTSTART:20261229T090000",
      "DTEND:20261229T113000",
      "SUMMARY:Dentist",
      "END:VEVENT",
      // DURATION-based single-day timed event (PT2H15M -> 135m)
      "BEGIN:VEVENT",
      "UID:workshop-dur@example.com",
      "DTSTART:20261230T130000",
      "DURATION:PT2H15M",
      "SUMMARY:Design workshop",
      "END:VEVENT",
      // DURATION-based multi-day all-day event (P5D -> Dec 26..30)
      "BEGIN:VEVENT",
      "UID:retreat-dur@example.com",
      "DTSTART;VALUE=DATE:20261226",
      "DURATION:P5D",
      "SUMMARY:Winter retreat",
      "END:VEVENT",
      // Midnight-ending timed event (22:00 to next day 00:00 -> stays single-day, 120m)
      "BEGIN:VEVENT",
      "UID:late-show@example.com",
      "DTSTART:20261227T220000",
      "DTEND:20261228T000000",
      "SUMMARY:Late concert",
      "END:VEVENT",
      // Long single-day timed event (09:00 to 18:00 = 540m -> clamped to valid 480m max)
      "BEGIN:VEVENT",
      "UID:all-day-conf@example.com",
      "DTSTART:20261228T090000",
      "DTEND:20261228T180000",
      "SUMMARY:Conference day",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const parsed = parseIcsEvents(ics);
    const byUid = new Map(parsed.map((ev) => [ev.uid, ev]));

    expect(byUid.get("trip-coast@example.com")).toMatchObject({
      dateKey: "2027-01-04",
      endDateKey: "2027-01-08",
      allDay: true,
      durationMinutes: null,
    });
    expect(byUid.get("two-day-course@example.com")).toMatchObject({
      dateKey: "2027-01-05",
      endDateKey: "2027-01-06",
      startTimeLabel: "09:00",
      endTimeLabel: "17:00",
      allDay: false,
    });
    expect(byUid.get("dentist@example.com")).toMatchObject({
      dateKey: "2026-12-29",
      endDateKey: "2026-12-29",
      startTimeLabel: "09:00",
      endTimeLabel: "11:30",
      durationMinutes: 150,
    });
    expect(byUid.get("workshop-dur@example.com")).toMatchObject({
      dateKey: "2026-12-30",
      endDateKey: "2026-12-30",
      endTimeLabel: "15:15",
      durationMinutes: 135,
    });
    expect(byUid.get("retreat-dur@example.com")).toMatchObject({
      dateKey: "2026-12-26",
      endDateKey: "2026-12-30",
      allDay: true,
    });
    expect(byUid.get("late-show@example.com")).toMatchObject({
      dateKey: "2026-12-27",
      endDateKey: "2026-12-27",
      durationMinutes: 120,
    });

    const sync = syncIcsToCore(core, { icsText: ics, spaceId });
    // All 8 non-past events come in; Old Trip (ended Dec 20) is left out!
    expect(sync.created).toBe(8);

    const items = core.listItems({ spaceId });
    const byRef = new Map(items.map((it) => [it.externalRef, it]));

    expect(byRef.get("ics:past-holiday@example.com")).toBeUndefined();

    const trip = byRef.get("ics:trip-coast@example.com");
    expect(trip).toMatchObject({
      title: "Trip to the coast",
      scheduledFor: "2027-01-04",
      estimatedMinutes: null,
      description: "Ends: 2027-01-08",
    });
    expect(trip?.meta).toMatchObject({ endDate: "2027-01-08", allDay: true });

    const course = byRef.get("ics:two-day-course@example.com");
    expect(course).toMatchObject({
      title: "09:00 Two-day course",
      scheduledFor: "2027-01-05",
      estimatedMinutes: null,
      description: "Ends: 2027-01-06 17:00",
    });
    expect(course?.meta).toMatchObject({ endDate: "2027-01-06", endTime: "17:00", allDay: false });

    const holiday = byRef.get("ics:ongoing-holiday@example.com");
    expect(holiday).toMatchObject({
      title: "Holiday",
      scheduledFor: "2026-12-21",
      estimatedMinutes: null,
    });
    expect(holiday?.meta).toMatchObject({ endDate: "2026-12-28", allDay: true });

    const dentist = byRef.get("ics:dentist@example.com");
    expect(dentist).toMatchObject({
      title: "09:00 Dentist",
      scheduledFor: "2026-12-29",
      estimatedMinutes: 150,
    });
    expect(dentist?.meta).toMatchObject({ endDate: null, endTime: "11:30" });

    expect(byRef.get("ics:workshop-dur@example.com")?.estimatedMinutes).toBe(135);
    expect(byRef.get("ics:retreat-dur@example.com")?.meta.endDate).toBe("2026-12-30");
    expect(byRef.get("ics:retreat-dur@example.com")?.estimatedMinutes).toBeNull();
    expect(byRef.get("ics:late-show@example.com")?.estimatedMinutes).toBe(120);
    expect(byRef.get("ics:late-show@example.com")?.meta.endDate).toBeNull();
    expect(byRef.get("ics:all-day-conf@example.com")?.estimatedMinutes).toBe(480);

    // Re-sync is idempotent
    const resync = syncIcsToCore(core, { icsText: ics, spaceId });
    expect(resync.created).toBe(0);
    expect(resync.updated).toBe(0);
    expect(resync.skipped).toBe(8);
  });

  it("updates synced duration on change while preserving manual user estimate edits", () => {
    const ics1 = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:checkup@example.com",
      "DTSTART:20261229T090000",
      "DTEND:20261229T100000",
      "SUMMARY:Checkup",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    syncIcsToCore(core, { icsText: ics1, spaceId });
    const item = core.listItems({ spaceId })[0];
    if (!item) throw new Error("Expected synced checkup item");
    expect(item.estimatedMinutes).toBe(60);

    // Calendar extends checkup to 11:30 -> synced estimate updates to 150
    const ics2 = ics1.replace("DTEND:20261229T100000", "DTEND:20261229T113000");
    const sync2 = syncIcsToCore(core, { icsText: ics2, spaceId });
    expect(sync2.updated).toBe(1);
    expect(core.getItem(item.id)?.estimatedMinutes).toBe(150);

    // User manually edits estimate to 180, then unchanged calendar re-syncs -> manual edit stays!
    core.updateItem(item.id, { estimatedMinutes: 180 });
    const sync3 = syncIcsToCore(core, { icsText: ics2, spaceId });
    expect(sync3.updated).toBe(0);
    expect(core.getItem(item.id)?.estimatedMinutes).toBe(180);
  });

  it("preserves manual user edits to meta.endDate and meta.startTime on unchanged re-imports while applying genuine upstream changes", () => {
    const ics1 = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:coastal-trip@example.com",
      "DTSTART;VALUE=DATE:20270104",
      "DTEND;VALUE=DATE:20270109",
      "SUMMARY:Coastal trip",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:dentist-visit@example.com",
      "DTSTART:20261229T090000",
      "DTEND:20261229T100000",
      "SUMMARY:Dentist visit",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    expect(syncIcsToCore(core, { icsText: ics1, spaceId }).created).toBe(2);
    const items = core.listItems({ spaceId });
    const trip = items.find((i) => i.externalRef === "ics:coastal-trip@example.com");
    const dentist = items.find((i) => i.externalRef === "ics:dentist-visit@example.com");
    if (!trip || !dentist) throw new Error("Expected synced items");
    expect(trip.meta.endDate).toBe("2027-01-08");
    expect(dentist.meta.startTime).toBe("09:00");

    // User manually reschedules trip endDate and dentist startTime
    core.updateItem(trip.id, {
      scheduledFor: "2027-01-05",
      meta: { ...trip.meta, endDate: "2027-01-10" },
    });
    core.updateItem(dentist.id, { startTime: "11:15" });

    // Unchanged ICS re-import MUST NOT overwrite manual endDate or startTime
    const unchanged = syncIcsToCore(core, { icsText: ics1, spaceId });
    expect(unchanged.updated).toBe(0);
    expect(unchanged.skipped).toBe(2);
    expect(core.getItem(trip.id)?.scheduledFor).toBe("2027-01-05");
    expect(core.getItem(trip.id)?.meta.endDate).toBe("2027-01-10");
    expect(core.getItem(dentist.id)?.meta.startTime).toBe("11:15");

    // Also preserves user clearing startTime on unchanged re-import
    core.updateItem(dentist.id, { startTime: null });
    const unchangedAfterClear = syncIcsToCore(core, { icsText: ics1, spaceId });
    expect(unchangedAfterClear.updated).toBe(0);
    expect(core.getItem(dentist.id)?.meta.startTime).toBeUndefined();

    // Genuine upstream changes to endDate and startTime DO propagate
    const ics2 = ics1
      .replace("DTEND;VALUE=DATE:20270109", "DTEND;VALUE=DATE:20270113")
      .replace("DTSTART:20261229T090000", "DTSTART:20261229T133000")
      .replace("DTEND:20261229T100000", "DTEND:20261229T143000");
    const upstreamChanged = syncIcsToCore(core, { icsText: ics2, spaceId });
    expect(upstreamChanged.updated).toBe(2);
    expect(core.getItem(trip.id)?.meta.endDate).toBe("2027-01-12");
    expect(core.getItem(dentist.id)?.meta.startTime).toBe("13:30");

    // Upstream turning multi-day -> single-day clears endDate, and timed -> all-day clears startTime
    const ics3 = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:coastal-trip@example.com",
      "DTSTART;VALUE=DATE:20270104",
      "DTEND;VALUE=DATE:20270105",
      "SUMMARY:Coastal trip",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:dentist-visit@example.com",
      "DTSTART;VALUE=DATE:20261229",
      "SUMMARY:Dentist visit",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const upstreamCleared = syncIcsToCore(core, { icsText: ics3, spaceId });
    expect(upstreamCleared.updated).toBe(2);
    expect(core.getItem(trip.id)?.meta.endDate).toBeNull();
    expect(core.getItem(dentist.id)?.meta.startTime).toBeUndefined();
  });

  it("includes ongoing multi-day events in Today, listItems range queries, and bootstrap without treating them as rollover", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:holiday@example.com",
      "DTSTART;VALUE=DATE:20261221",
      "DTEND;VALUE=DATE:20261229",
      "SUMMARY:Holiday",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    syncIcsToCore(core, { icsText: ics, spaceId });

    // Also add an actual rollover task from Dec 22
    const leftover = core.createItem({
      spaceId,
      title: "Send invoice",
      scheduledFor: "2026-12-22",
    });

    // Today is Dec 25: Holiday (Dec 21..28) MUST be in scheduledItems, NOT rolloverItems!
    const summary = core.getTodaySummary("2026-12-25");
    expect(summary.scheduledItems.map((i) => i.title)).toEqual(["Holiday"]);
    expect(summary.scheduledTotal).toBe(1);
    expect(summary.scheduledOpenTotal).toBe(1);
    expect(summary.rolloverItems.map((i) => i.title)).toEqual(["Send invoice"]);
    expect(summary.rolloverTotal).toBe(1);

    // Bootstrap counts Holiday on Today
    expect(core.getBootstrap({ dateKey: "2026-12-25" }).counts.today).toBe(1);

    // welcomeBackClear moves only the real leftover, leaving Holiday's start date intact!
    const cleared = core.welcomeBackClear({ action: "keep_today", dateKey: "2026-12-25" });
    expect(cleared.count).toBe(1);
    expect(core.getItem(leftover.id)?.scheduledFor).toBe("2026-12-25");
    const holiday = core.listItems({ spaceId }).find((i) => i.title === "Holiday");
    if (!holiday) throw new Error("Expected Holiday item");
    expect(holiday.scheduledFor).toBe("2026-12-21");

    // reorderTodayItems allows an ongoing multi-day event on Today
    expect(() =>
      core.reorderTodayItems({
        dateKey: "2026-12-25",
        moves: [
          { id: holiday.id, position: "a0" },
          { id: leftover.id, position: "a1" },
        ],
      }),
    ).not.toThrow();

    // listItems date-range query for a week starting AFTER scheduledFor (Dec 28..Jan 3) still finds Holiday!
    const dec28Week = core.listItems({
      spaceId,
      scheduledFrom: "2026-12-28",
      scheduledTo: "2027-01-03",
    });
    expect(dec28Week.map((i) => i.title)).toContain("Holiday");

    // Once past Dec 28 (on Dec 29), Holiday is no longer in scheduledItems for Dec 29
    const dec29 = core.getTodaySummary("2026-12-29");
    expect(dec29.scheduledItems.map((i) => i.title)).not.toContain("Holiday");
    expect(dec29.rolloverItems.map((i) => i.title)).toContain("Holiday");
  });

  it("stores, validates, exposes, and exports dailyCapacityMinutes cleanly", () => {
    expect(core.getDailyCapacityMinutes()).toBeNull();
    expect(core.getBootstrap().dailyCapacityMinutes).toBeNull();

    expect(core.setDailyCapacityMinutes(360)).toBe(360);
    expect(core.getDailyCapacityMinutes()).toBe(360);
    expect(core.getBootstrap().dailyCapacityMinutes).toBe(360);

    // Included in portable JSON export
    const exported = buildWorkspaceJsonExport(core);
    expect(exported.appState.daily_capacity_minutes).toBe(360);

    // Bounds & agent access enforced
    expect(() => core.setDailyCapacityMinutes(0)).toThrow();
    expect(() => core.setDailyCapacityMinutes(1441)).toThrow();
    expect(() =>
      core.setDailyCapacityMinutes(480, { actor: { type: "agent", id: "bot-1" } }),
    ).toThrow(/human user/i);

    // Can be cleared back to null
    expect(core.setDailyCapacityMinutes(null)).toBeNull();
    expect(core.getBootstrap().dailyCapacityMinutes).toBeNull();
  });

  it("shifts and clears meta.endDate automatically on schedule, unschedule, Later, and bulk updates, with clean Undo/Redo", () => {
    const trip = core.createItem({
      spaceId,
      title: "Offsite workshop",
      scheduledFor: "2026-12-28",
      meta: { connector: "ics", allDay: true, endDate: "2026-12-30" },
    });

    // Reschedule earlier without passing meta -> preserves 3-day span (Dec 20..Dec 22)
    const movedEarlier = core.updateItem(
      trip.id,
      { scheduledFor: "2026-12-20" },
      { batchId: "move-earlier" },
    );
    expect(movedEarlier.scheduledFor).toBe("2026-12-20");
    expect(movedEarlier.meta.endDate).toBe("2026-12-22");

    // Reschedule past the old endDate -> preserves 3-day span (Jan 5..Jan 7)
    const movedLater = core.updateItem(
      trip.id,
      { scheduledFor: "2027-01-05" },
      { batchId: "move-later" },
    );
    expect(movedLater.scheduledFor).toBe("2027-01-05");
    expect(movedLater.meta.endDate).toBe("2027-01-07");

    // Undo and Redo restore both scheduledFor and meta.endDate cleanly
    core.undoBatch("move-later");
    expect(core.getItem(trip.id)).toMatchObject({
      scheduledFor: "2026-12-20",
      meta: expect.objectContaining({ endDate: "2026-12-22" }),
    });
    core.redoBatch("move-later");
    expect(core.getItem(trip.id)).toMatchObject({
      scheduledFor: "2027-01-05",
      meta: expect.objectContaining({ endDate: "2027-01-07" }),
    });

    // Unschedule removes meta.endDate so replanning never creates an expanded span
    const unscheduled = core.updateItem(
      trip.id,
      { scheduledFor: null },
      { batchId: "unschedule-trip" },
    );
    expect(unscheduled.scheduledFor).toBeNull();
    expect(unscheduled.meta.endDate).toBeUndefined();

    const replanned = core.updateItem(
      trip.id,
      { scheduledFor: "2026-12-20" },
      { batchId: "replan-trip" },
    );
    expect(replanned.scheduledFor).toBe("2026-12-20");
    expect(replanned.meta.endDate).toBeUndefined();

    // Undo replan + undo unschedule restores the original 3-day span
    core.undoBatch("replan-trip");
    core.undoBatch("unschedule-trip");
    expect(core.getItem(trip.id)).toMatchObject({
      scheduledFor: "2027-01-05",
      meta: expect.objectContaining({ endDate: "2027-01-07" }),
    });

    // Moving to Later (waitingOn: "date") clears scheduledFor AND removes meta.endDate; Undo restores both
    const parkedLater = core.updateItem(trip.id, { waitingOn: "date" }, { batchId: "park-later" });
    expect(parkedLater.scheduledFor).toBeNull();
    expect(parkedLater.meta.endDate).toBeUndefined();
    core.undoBatch("park-later");
    expect(core.getItem(trip.id)).toMatchObject({
      scheduledFor: "2027-01-05",
      meta: expect.objectContaining({ endDate: "2027-01-07" }),
    });

    // Bulk schedule & bulk clear keep multi-day spans intact or cleanly cleared
    core.bulkUpdateItems({ ids: [trip.id], patch: { scheduledFor: "2027-02-01" } });
    expect(core.getItem(trip.id)).toMatchObject({
      scheduledFor: "2027-02-01",
      meta: expect.objectContaining({ endDate: "2027-02-03" }),
    });
    core.bulkUpdateItems({ ids: [trip.id], patch: { scheduledFor: null } });
    expect(core.getItem(trip.id)?.scheduledFor).toBeNull();
    expect(core.getItem(trip.id)?.meta.endDate).toBeUndefined();

    // Explicit meta.endDate provided alongside scheduledFor is never double-shifted
    const explicit = core.updateItem(trip.id, {
      scheduledFor: "2027-03-10",
      meta: { connector: "ics", allDay: true, endDate: "2027-03-15" },
    });
    expect(explicit.scheduledFor).toBe("2027-03-10");
    expect(explicit.meta.endDate).toBe("2027-03-15");

    // Pre-existing corrupted rows (unscheduled with stale endDate, or endDate < scheduledFor) drop stale endDate
    const corruptedUnscheduled = core.createItem({
      spaceId,
      title: "Corrupted unscheduled",
      scheduledFor: null,
      meta: { endDate: "2026-12-30" },
    });
    expect(
      core.updateItem(corruptedUnscheduled.id, { scheduledFor: "2026-12-20" }).meta.endDate,
    ).toBeUndefined();

    const corruptedInverted = core.createItem({
      spaceId,
      title: "Corrupted inverted",
      scheduledFor: "2026-12-31",
      meta: { endDate: "2026-12-30" },
    });
    expect(
      core.updateItem(corruptedInverted.id, { scheduledFor: "2026-12-20" }).meta.endDate,
    ).toBeUndefined();
  });
});
