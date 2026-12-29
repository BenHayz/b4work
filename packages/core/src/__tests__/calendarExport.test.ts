import {
  DEFAULT_DAEMON_PORT,
  formatPlainDuration,
  shiftDateKey,
  shiftDateKeyMonths,
} from "@b4work/contracts";
import { comingDates } from "@b4work/contracts/recurrence";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { CALENDAR_REPEAT_HORIZON_MONTHS, escapeIcsText, foldIcsLine } from "../calendarExport.ts";
import { parseIcsEvents, syncIcsToCore } from "../connectors.ts";
import { markdownToPlainText } from "../plainText.ts";

describe("Wave 20C: Hardened Outbound RFC 5545 Calendar Export (.ics)", () => {
  it("escapes control chars/newlines/delimiters and folds UTF-8 lines <= 75 octets without splitting emoji or CJK", () => {
    const evil = "Ship\r\nBEGIN:VEVENT\r\nSUMMARY:Injected\u0000\u0007;comma,slash\\end";
    const escaped = escapeIcsText(evil);
    expect(escaped.includes("\r") || escaped.includes("\n")).toBe(false);
    expect(escaped.includes("\0") || escaped.includes("\x07")).toBe(false);
    expect(escaped).toBe("Ship\\nBEGIN:VEVENT\\nSUMMARY:Injected\\;comma\\,slash\\\\end");

    const longLine = `SUMMARY:${"🚀日本語テスト".repeat(12)}`;
    const folded = foldIcsLine(longLine);
    const physicalLines = folded.split("\r\n");
    expect(physicalLines.length).toBeGreaterThan(2);
    for (const pl of physicalLines) {
      expect(Buffer.byteLength(pl, "utf8")).toBeLessThanOrEqual(75);
      // Verify no U+FFFD replacement chars from split UTF-8 code points
      expect(pl).not.toContain("\uFFFD");
    }
    // Unfolding reproduces exact original string
    expect(folded.replace(/\r\n /g, "")).toBe(longLine);
  });

  it("emits valid CRLF RFC 5545 VEVENTs, exclusive next-day DTEND, due milestones, double-gated cycles, privacy default & echo-loop guard", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const work = core.createSpace({ name: "Work", template: "project" });
      const health = core.createSpace({ name: "Health", template: "life_area" });

      // Scheduled item on leap-year boundary with private description & injection payload in title
      core.createItem({
        spaceId: work.space.id,
        title: "Leap year\r\nBEGIN:VEVENT\r\nSUMMARY:PWN",
        description: "TOP_SECRET_PRIVATE_NOTE",
        scheduledFor: "2028-02-28",
        dueAt: "2028-03-02T23:59:59.000Z",
      });

      // GitHub-synced sense item MUST still export
      core.createItem({
        spaceId: work.space.id,
        title: "Review PR #42",
        scheduledFor: "2026-12-31",
        source: "sense",
        externalRef: "github:pr:42",
        meta: { connector: "github" },
      });

      // ICS-imported sense item MUST be excluded by default (echo-loop prevention!)
      syncIcsToCore(core, {
        spaceId: work.space.id,
        icsText: [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "BEGIN:VEVENT",
          "UID:ext-meeting-1@example.com",
          "DTSTART;VALUE=DATE:20261224",
          "DTEND;VALUE=DATE:20261225",
          "SUMMARY:Imported Standup",
          "END:VEVENT",
          "END:VCALENDAR",
        ].join("\r\n"),
        fromDateKey: "2026-12-20",
        toDateKey: "2026-12-31",
      });

      // Active cycle in Work
      core.createCycle({
        spaceId: work.space.id,
        name: "Sprint 1",
        startDate: "2026-12-21",
        endDate: "2026-12-31",
        status: "active",
      });

      // Default summaryOnly=true export
      const ics = core.exportCalendarIcs({ now: new Date("2026-12-22T12:00:00Z") });

      // Strict CRLF only (no bare LF)
      expect(ics.endsWith("\r\n")).toBe(true);
      expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);

      // Every physical line <= 75 UTF-8 octets
      for (const pl of ics.split("\r\n")) {
        expect(Buffer.byteLength(pl, "utf8")).toBeLessThanOrEqual(75);
      }

      // Exactly 4 VEVENTs: leap item scheduled, leap item [Due], GitHub PR, and Cycle (NO injected VEVENT, NO imported ICS echo!)
      const parsed = parseIcsEvents(ics);
      expect(parsed.length).toBe(4);
      expect(ics).not.toContain("TOP_SECRET_PRIVATE_NOTE");
      expect(ics).not.toContain("Imported Standup");
      expect(ics).toContain("Review PR #42");
      expect(ics).toContain("DTSTART;VALUE=DATE:20280228");
      expect(ics).toContain("DTEND;VALUE=DATE:20280229");
      expect(ics).toContain("DTSTART;VALUE=DATE:20261231");
      expect(ics).toContain("DTEND;VALUE=DATE:20270101");
      expect(ics).toContain("[Due] Leap year");
      expect(ics).toContain("[Cycle] Work: Sprint 1");
      expect(ics).not.toContain("STATUS:COMPLETED");

      // summaryOnly=false includes description
      const fullIcs = core.exportCalendarIcs({ summaryOnly: false });
      expect(fullIcs).toContain("TOP_SECRET_PRIVATE_NOTE");

      // per_space calendar gating excludes non-opted-in Spaces & personal items, and double-gates cycles
      core.setModuleConfig("calendar", { globalMode: "per_space" });
      core.setModuleConfig("calendar", { spaceId: health.space.id, enabled: true });
      core.createItem({
        spaceId: health.space.id,
        title: "Dentist",
        scheduledFor: "2026-12-26",
      });
      core.createItem({
        spaceId: null,
        title: "Personal errand",
        scheduledFor: "2026-12-26",
      });

      const perSpaceIcs = core.exportCalendarIcs();
      expect(perSpaceIcs).toContain("Dentist");
      expect(perSpaceIcs).not.toContain("Review PR #42");
      expect(perSpaceIcs).not.toContain("Sprint 1");
      expect(perSpaceIcs).not.toContain("Personal errand");

      expect(() => core.exportCalendarIcs({ spaceId: work.space.id })).toThrow(/calendar/i);
      expect(() => core.exportCalendarIcs({ spaceId: null })).toThrow(/calendar/i);

      // Disabled calendar throws MODULE_DISABLED
      core.setModuleConfig("calendar", { globalMode: "disabled" });
      expect(() => core.exportCalendarIcs()).toThrow(
        /Calendar is off\. Turn it on in the app, under Settings → Modules\./,
      );
    } finally {
      core.close();
    }
  });

  it('gives the "Personal" Space feed and the No Space feed distinct calendar names and error messages', () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space: personal } = core.createSpace({ name: "Personal", template: "life_area" });
      core.createItem({
        spaceId: personal.id,
        title: "Buy milk",
        scheduledFor: "2026-12-25",
      });
      core.createItem({
        spaceId: null,
        type: "task",
        title: "Loose item",
        scheduledFor: "2026-12-25",
      });

      const personalSpaceIcs = core.exportCalendarIcs({ spaceId: personal.id });
      expect(personalSpaceIcs).toContain("X-WR-CALNAME:B4Work — Personal\r\n");
      expect(personalSpaceIcs).toContain("SUMMARY:Buy milk");
      expect(personalSpaceIcs).not.toContain("SUMMARY:Loose item");

      const noSpaceIcs = core.exportCalendarIcs({ spaceId: null });
      expect(noSpaceIcs).toContain("X-WR-CALNAME:B4Work — No Space\r\n");
      expect(noSpaceIcs).toContain("SUMMARY:Loose item");
      expect(noSpaceIcs).not.toContain("SUMMARY:Buy milk");

      core.setModuleConfig("calendar", { globalMode: "per_space" });
      expect(() => core.exportCalendarIcs({ spaceId: null })).toThrow(/No Space/);
      expect(() => core.exportCalendarIcs({ spaceId: null })).not.toThrow(/Personal/);
    } finally {
      core.close();
    }
  });

  it("omits VALARM by default and attaches morning VALARM only to open due-date events when enabled", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space: work } = core.createSpace({ name: "Work", template: "project" });
      const plain = core.createItem({
        spaceId: work.id,
        title: "Write release notes",
        scheduledFor: "2026-12-27",
      });
      const dueOnly = core.createItem({
        spaceId: work.id,
        title: "Pay the rent",
        dueAt: "2026-12-28T23:59:59.000Z",
      });
      const split = core.createItem({
        spaceId: work.id,
        title: "Renew the web address\r\nEND:VALARM\r\nSUMMARY:PWN",
        scheduledFor: "2026-12-26",
        dueAt: "2026-12-29T23:59:59.000Z",
      });
      const sameDay = core.createItem({
        spaceId: work.id,
        title: "File quarterly taxes",
        scheduledFor: "2026-12-30",
        dueAt: "2026-12-30T23:59:59.000Z",
      });
      const completedDue = core.createItem({
        spaceId: work.id,
        title: "Already paid bill",
        dueAt: "2026-12-31T23:59:59.000Z",
      });
      core.updateItem(completedDue.id, { completedAt: "2026-12-27T09:00:00.000Z" });
      core.createCycle({
        spaceId: work.id,
        name: "Sprint 1",
        startDate: "2026-12-21",
        endDate: "2026-12-31",
        status: "active",
      });

      const extractEvents = (ics: string) =>
        ics
          .replace(/\r\n /g, "")
          .split("BEGIN:VEVENT\r\n")
          .slice(1)
          .map((chunk) => chunk.split("END:VEVENT")[0] ?? "");

      // Default: VALARM is off
      const defaultIcs = core.exportCalendarIcs({ includeCompleted: true });
      expect(defaultIcs).not.toContain("BEGIN:VALARM");

      // Opt-in via saved setting (uses configured morningReminderTime -> PT8H30M)
      core.updateReminderSettings({
        calendarFeedReminders: true,
        morningReminderTime: "08:30",
      });
      const enabledIcs = core.exportCalendarIcs({ includeCompleted: true });
      for (const pl of enabledIcs.split("\r\n")) {
        expect(Buffer.byteLength(pl, "utf8")).toBeLessThanOrEqual(75);
      }
      const events = extractEvents(enabledIcs);
      const byUid = (uid: string) => events.find((ev) => ev.includes(`UID:${uid}\r\n`)) ?? "";

      // Plain scheduled item, completed due item, split item's scheduled day, and cycle have NO VALARM
      expect(byUid(`b4work-item-${plain.id}@local`)).not.toContain("BEGIN:VALARM");
      expect(byUid(`b4work-item-${split.id}@local`)).not.toContain("BEGIN:VALARM");
      expect(byUid(`b4work-due-${completedDue.id}@local`)).not.toContain("BEGIN:VALARM");
      expect(events.find((ev) => ev.includes("[Cycle]"))).not.toContain("BEGIN:VALARM");

      // Due-only, split [Due], and same-day scheduled+due open items DO get VALARM with escaped description
      for (const uid of [
        `b4work-due-${dueOnly.id}@local`,
        `b4work-due-${split.id}@local`,
        `b4work-item-${sameDay.id}@local`,
      ]) {
        const block = byUid(uid);
        expect(block, uid).toContain("BEGIN:VALARM\r\n");
        expect(block, uid).toContain("ACTION:DISPLAY\r\n");
        expect(block, uid).toContain("TRIGGER:PT8H30M\r\n");
        expect(block, uid).toContain("END:VALARM\r\n");
      }
      // Adversarial title cannot break out of DESCRIPTION inside VALARM
      expect(byUid(`b4work-due-${split.id}@local`)).toContain(
        "DESCRIPTION:Due today: Renew the web address\\nEND:VALARM\\nSUMMARY:PWN\r\n",
      );
      expect(parseIcsEvents(enabledIcs)).toHaveLength(7);

      // Explicit includeReminders: false overrides saved setting; default time is PT9H
      expect(core.exportCalendarIcs({ includeReminders: false })).not.toContain("BEGIN:VALARM");
      core.updateReminderSettings({ calendarFeedReminders: false, morningReminderTime: "09:00" });
      expect(core.exportCalendarIcs({ includeReminders: true })).toContain("TRIGGER:PT9H\r\n");
    } finally {
      core.close();
    }
  });

  it("includes a valid folded RFC 5545 URL property on each exported item event with both summaryOnly true and false", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space: work } = core.createSpace({ name: "Work", template: "project" });
      const item = core.createItem({
        spaceId: work.id,
        title: "Renew the web address",
        description: "Keep private when summaryOnly is true",
        scheduledFor: "2026-12-26",
        dueAt: "2026-12-28T23:59:59.000Z",
      });

      const defaultSummaryOnly = core.exportCalendarIcs({ summaryOnly: true });
      const defaultUnfolded = defaultSummaryOnly.replace(/\r\n /g, "");
      const defaultUrl = `URL:http://127.0.0.1:${DEFAULT_DAEMON_PORT}/?item=${item.id}\r\n`;
      expect(defaultUnfolded.split(defaultUrl).length - 1).toBe(2);
      expect(defaultSummaryOnly).not.toContain("Keep private when summaryOnly is true");

      // Custom long baseUrl folds cleanly <= 75 UTF-8 octets and works with summaryOnly: false
      const longBase = "http://my-home-workstation-server.local:4311";
      const fullWithLongUrl = core.exportCalendarIcs({
        summaryOnly: false,
        baseUrl: `${longBase}/ignored/path`,
      });
      for (const pl of fullWithLongUrl.split("\r\n")) {
        expect(Buffer.byteLength(pl, "utf8")).toBeLessThanOrEqual(75);
      }
      const expectedLine = `URL:${longBase}/?item=${item.id}`;
      expect(Buffer.byteLength(expectedLine, "utf8")).toBeGreaterThan(75);
      expect(fullWithLongUrl).not.toContain(`${expectedLine}\r\n`);
      const fullUnfolded = fullWithLongUrl.replace(/\r\n /g, "");
      expect(fullUnfolded.split(`${expectedLine}\r\n`).length - 1).toBe(2);
      expect(fullWithLongUrl).toContain("Keep private when summaryOnly is true");

      // Unsafe baseUrl schemes fall back safely to default loopback URL
      const unsafeBase = core.exportCalendarIcs({ baseUrl: "javascript:alert(1)" });
      expect(unsafeBase.replace(/\r\n /g, "")).toContain(defaultUrl);
    } finally {
      core.close();
    }
  });

  it("matches B4Work's calendar day-for-day across January 2027 and projects 3 months ahead (#79)", () => {
    const refNow = new Date(2026, 11, 27, 12, 0, 0); // local 2026-12-27
    const todayKey = "2026-12-27";
    const horizonEnd = shiftDateKeyMonths(todayKey, CALENDAR_REPEAT_HORIZON_MONTHS);
    expect(horizonEnd).toBe("2027-03-27");

    const core = new B4WorkCore(":memory:", { clock: () => refNow });
    try {
      const { space: home } = core.createSpace({ name: "Home", template: "life_area" });

      const water = core.createItem({
        spaceId: home.id,
        title: "Water the plants",
        scheduledFor: "2026-12-28",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      const stretch = core.createItem({
        spaceId: home.id,
        title: "Stretch",
        scheduledFor: "2026-12-26",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      const rent = core.createItem({
        spaceId: home.id,
        title: "Pay the rent",
        dueAt: "2027-01-01T23:59:59.000Z",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });
      const dentist = core.createItem({
        spaceId: home.id,
        title: "Dentist",
        scheduledFor: "2027-01-05",
      });

      const items = [water, stretch, rent, dentist];
      const ics1 = core.exportCalendarIcs({ now: refNow });
      const ics2 = core.exportCalendarIcs({ now: refNow });

      // RFC 5545 line length & CRLF checks across all projected VEVENTs
      expect(ics1.endsWith("\r\n")).toBe(true);
      expect(ics1.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
      for (const pl of ics1.split("\r\n")) {
        expect(Buffer.byteLength(pl, "utf8")).toBeLessThanOrEqual(75);
      }

      const events1 = parseIcsEvents(ics1);
      const events2 = parseIcsEvents(ics2);
      // Deterministic UIDs and exact output across repeated exports
      expect(events1.map((e) => e.uid)).toEqual(events2.map((e) => e.uid));
      expect(new Set(events1.map((e) => e.uid)).size).toBe(events1.length);

      // Nothing is projected beyond the 3-month horizon (2027-03-27)
      for (const ev of events1) {
        expect(ev.dateKey <= horizonEnd).toBe(true);
      }

      // Compute expected B4Work calendar days for every day of January 2027 (and its Mon-Sun grid 2026-12-28..2027-01-31)
      const gridFrom = "2026-12-28";
      const gridTo = "2027-01-31";
      const expectedByDay = new Map<string, string[]>();
      const addExpected = (dateKey: string, title: string) => {
        if (dateKey < gridFrom || dateKey > gridTo) return;
        const list = expectedByDay.get(dateKey) ?? [];
        list.push(title);
        expectedByDay.set(dateKey, list);
      };
      for (const item of items) {
        const dueKey = item.dueAt?.slice(0, 10) ?? null;
        if (item.scheduledFor) addExpected(item.scheduledFor, item.title);
        if (dueKey && dueKey !== item.scheduledFor) addExpected(dueKey, item.title);
        for (const nextDay of comingDates(item, { from: gridFrom, to: gridTo, todayKey })) {
          addExpected(nextDay, item.title);
        }
      }

      const actualByDay = new Map<string, string[]>();
      const normalizeTitle = (summary: string) =>
        summary.replace(/^↻ /, "").replace(/^\[Due\] /, "");
      for (const ev of events1) {
        if (ev.dateKey < gridFrom || ev.dateKey > gridTo) continue;
        const list = actualByDay.get(ev.dateKey) ?? [];
        list.push(normalizeTitle(ev.summary));
        actualByDay.set(ev.dateKey, list);
      }

      // Every single day in the January 2027 month grid must match B4Work's calendar!
      for (let day = gridFrom; day <= gridTo; day = shiftDateKey(day, 1)) {
        const expected = (expectedByDay.get(day) ?? []).sort();
        const actual = (actualByDay.get(day) ?? []).sort();
        expect(actual, `day ${day}`).toEqual(expected);
      }

      // Spot-check the exact issue #79 table counts
      const waterGridDays = events1
        .filter(
          (e) =>
            e.summary.includes("Water the plants") && e.dateKey >= gridFrom && e.dateKey <= gridTo,
        )
        .map((e) => e.dateKey);
      expect(waterGridDays).toEqual([
        "2026-12-28",
        "2027-01-04",
        "2027-01-11",
        "2027-01-18",
        "2027-01-25",
      ]);

      const stretchJanDays = events1
        .filter((e) => e.summary.includes("Stretch") && e.dateKey.startsWith("2027-01-"))
        .map((e) => e.dateKey);
      expect(stretchJanDays).toHaveLength(31);

      const rentEvents = events1.filter((e) => e.summary.includes("Pay the rent"));
      expect(
        rentEvents.map((e) => ({ dateKey: e.dateKey, summary: e.summary, uid: e.uid })),
      ).toEqual([
        {
          dateKey: "2027-01-01",
          summary: "[Due] Pay the rent",
          uid: `b4work-due-${rent.id}@local`,
        },
        {
          dateKey: "2027-02-01",
          summary: "↻ [Due] Pay the rent",
          uid: `b4work-due-${rent.id}-repeat-2027-02-01@local`,
        },
        {
          dateKey: "2027-03-01",
          summary: "↻ [Due] Pay the rent",
          uid: `b4work-due-${rent.id}-repeat-2027-03-01@local`,
        },
      ]);

      const dentistEvents = events1.filter((e) => e.summary.includes("Dentist"));
      expect(dentistEvents).toHaveLength(1);
      expect(dentistEvents[0]?.dateKey).toBe("2027-01-05");
      expect(dentistEvents[0]?.summary).toBe("Dentist");

      // Projected occurrences carry `↻ ` while current planned occurrences do not
      expect(events1.find((e) => e.uid === `b4work-item-${water.id}@local`)?.summary).toBe(
        "Water the plants",
      );
      expect(
        events1.find((e) => e.uid === `b4work-item-${water.id}-repeat-2027-01-04@local`)?.summary,
      ).toBe("↻ Water the plants");
    } finally {
      core.close();
    }
  });

  it("respects completion-based, closed, archived, request, month-end, VALARM, URL, and summaryOnly rules for projected repeats", () => {
    const refNow = new Date(2027, 0, 15, 12, 0, 0); // local 2027-01-15 -> horizon 2027-04-15
    const core = new B4WorkCore(":memory:", { clock: () => refNow });
    try {
      const { space: work, statuses } = core.createSpace({ name: "Work", template: "project" });
      const { space: reqSpace } = core.createSpace({ name: "Requests", template: "project" });
      const canceledStatus = statuses.find((s) => s.group === "canceled");
      expect(canceledStatus).toBeDefined();

      // Configure repeating requests in reqSpace so monthly items there don't project future occurrences
      core.setModuleConfig("custom_fields", { spaceId: reqSpace.id, enabled: true });
      const arrivedField = core.createFieldDefinition({
        spaceId: reqSpace.id,
        label: "Arrived",
        type: "date",
      });
      core.updateSpace(reqSpace.id, { settings: { requests: { arrived: arrivedField.key } } });

      // 1. from: "completion" -> only current occurrence, zero projected
      const fromCompletion = core.createItem({
        spaceId: work.id,
        title: "Change water filter",
        scheduledFor: "2027-01-20",
        repeatRule: { frequency: "monthly", interval: 1, from: "completion" },
      });

      // 2. Completed repeating item -> even with includeCompleted=true, zero projected
      const completedRepeat = core.createItem({
        spaceId: work.id,
        title: "Completed weekly sync",
        scheduledFor: "2027-01-16",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      // Mark completed directly without keeping its spawned successor
      core.updateItem(completedRepeat.id, { completedAt: "2027-01-15T10:00:00.000Z" });
      const spawnedAfterComplete = core
        .listItems({ spaceId: work.id })
        .find((i) => i.id !== completedRepeat.id && i.title === "Completed weekly sync");
      if (spawnedAfterComplete) core.deleteItem(spawnedAfterComplete.id);

      // 3. Canceled repeating item -> zero projected even with includeCompleted=true
      const canceledRepeat = core.createItem({
        spaceId: work.id,
        title: "Canceled weekly review",
        scheduledFor: "2027-01-17",
        repeatRule: { frequency: "weekly", interval: 1, from: "scheduled" },
      });
      core.updateItem(canceledRepeat.id, { statusId: canceledStatus?.id });

      // 4. Archived repeating item -> zero real or projected
      const archivedRepeat = core.createItem({
        spaceId: work.id,
        title: "Archived daily check",
        scheduledFor: "2027-01-18",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });
      core.updateItem(archivedRepeat.id, { archivedAt: "2027-01-15T10:00:00.000Z" });

      // 5. Repeating request item in reqSpace -> only real due event, zero projected
      const requestItem = core.createItem({
        spaceId: reqSpace.id,
        title: "Monthly utility statement",
        dueAt: "2027-01-25T23:59:59.000Z",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });

      // 6. Month-end 31st monthly due-only item -> clamps Feb 28 then returns to Mar 31!
      const monthEndDue = core.createItem({
        spaceId: work.id,
        title: "Month-end invoice",
        description: "Send **invoice** to [[Accounting]]",
        dueAt: "2027-01-31T23:59:59.000Z",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });

      // 7. Same-day scheduled+due repeating item -> gets VALARM on current and projected days
      const sameDayDue = core.createItem({
        spaceId: work.id,
        title: "Payroll run",
        scheduledFor: "2027-01-20",
        dueAt: "2027-01-20T23:59:59.000Z",
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });

      // 8. Daily item scheduled Jan 16 with later due Jan 18 -> emits BOTH the real [Due] event
      //    and the Jan 18 projected occurrence with distinct UIDs!
      const splitDaily = core.createItem({
        spaceId: work.id,
        title: "Daily build check",
        scheduledFor: "2027-01-16",
        dueAt: "2027-01-18T23:59:59.000Z",
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });

      const extractBlocks = (ics: string) =>
        ics
          .replace(/\r\n /g, "")
          .split("BEGIN:VEVENT\r\n")
          .slice(1)
          .map((chunk) => chunk.split("END:VEVENT")[0] ?? "");

      // Export with includeCompleted + reminders + summaryOnly: true
      const summaryIcs = core.exportCalendarIcs({
        now: refNow,
        includeCompleted: true,
        includeReminders: true,
        summaryOnly: true,
      });
      const summaryEvents = parseIcsEvents(summaryIcs);
      const summaryBlocks = extractBlocks(summaryIcs);
      const blockByUid = (uid: string) =>
        summaryBlocks.find((b) => b.includes(`UID:${uid}\r\n`)) ?? "";

      // Exclusions: completion-based, completed, canceled, archived, repeating request
      expect(summaryEvents.filter((e) => e.uid.includes(fromCompletion.id))).toHaveLength(1);
      expect(summaryEvents.filter((e) => e.uid.includes(completedRepeat.id))).toHaveLength(1);
      const canceledBlocks = summaryBlocks.filter((b) => b.includes(canceledRepeat.id));
      expect(canceledBlocks).toHaveLength(1);
      expect(canceledBlocks[0]).toContain("SUMMARY:[Canceled] Canceled weekly review\r\n");
      expect(canceledBlocks[0]).toContain("STATUS:CANCELLED\r\n");
      expect(summaryEvents.filter((e) => e.uid.includes(archivedRepeat.id))).toHaveLength(0);
      expect(summaryEvents.filter((e) => e.uid.includes(requestItem.id))).toHaveLength(1);

      // Month-end clamping: Jan 31 -> Feb 28 -> Mar 31 (horizon is Apr 15, so Apr 30 excluded)
      const monthEndEvents = summaryEvents.filter((e) => e.uid.includes(monthEndDue.id));
      expect(monthEndEvents.map((e) => e.dateKey)).toEqual([
        "2027-01-31",
        "2027-02-28",
        "2027-03-31",
      ]);

      // summaryOnly: true omits private notes on both current and projected events, while keeping URL
      expect(summaryIcs).not.toContain("Accounting");
      for (const uid of [
        `b4work-due-${monthEndDue.id}@local`,
        `b4work-due-${monthEndDue.id}-repeat-2027-02-28@local`,
        `b4work-due-${monthEndDue.id}-repeat-2027-03-31@local`,
      ]) {
        const block = blockByUid(uid);
        expect(block, uid).toContain(
          `URL:http://127.0.0.1:${DEFAULT_DAEMON_PORT}/?item=${monthEndDue.id}\r\n`,
        );
        expect(block, uid).toContain("BEGIN:VALARM\r\n");
        expect(block, uid).toContain("DESCRIPTION:Due today: Month-end invoice\r\n");
      }

      // Same-day scheduled+due repeating item gets VALARM on projected occurrences too
      const payrollProj = blockByUid(`b4work-item-${sameDayDue.id}-repeat-2027-02-20@local`);
      expect(payrollProj).toContain("SUMMARY:↻ Payroll run\r\n");
      expect(payrollProj).toContain("BEGIN:VALARM\r\n");
      expect(payrollProj).toContain("DESCRIPTION:Due today: Payroll run\r\n");

      // Daily split item: Jan 18 emits BOTH its real [Due] milestone (with VALARM) AND its
      // projected repeat occurrence (without VALARM), with distinct UIDs!
      const splitJan18 = summaryEvents.filter(
        (e) => e.uid.includes(splitDaily.id) && e.dateKey === "2027-01-18",
      );
      expect(splitJan18.map((e) => e.uid).sort()).toEqual(
        [
          `b4work-due-${splitDaily.id}@local`,
          `b4work-item-${splitDaily.id}-repeat-2027-01-18@local`,
        ].sort(),
      );
      expect(blockByUid(`b4work-due-${splitDaily.id}@local`)).toContain("BEGIN:VALARM\r\n");
      expect(blockByUid(`b4work-item-${splitDaily.id}-repeat-2027-01-18@local`)).not.toContain(
        "BEGIN:VALARM",
      );
      expect(blockByUid(`b4work-item-${splitDaily.id}-repeat-2027-01-19@local`)).not.toContain(
        "BEGIN:VALARM",
      );

      // With summaryOnly: false and reminders off, projected events include clean plain-text notes and no VALARM
      const fullIcs = core.exportCalendarIcs({
        now: refNow,
        includeReminders: false,
        summaryOnly: false,
      });
      expect(fullIcs).not.toContain("BEGIN:VALARM");
      const fullMonthEndProj = parseIcsEvents(fullIcs).find(
        (e) => e.uid === `b4work-due-${monthEndDue.id}-repeat-2027-02-28@local`,
      );
      expect(fullMonthEndProj?.description).toBe("Space: Work\n\nSend invoice to Accounting");
    } finally {
      core.close();
    }
  });

  it("renders clean plain-text descriptions and plain-word metadata when summaryOnly is false (#79)", () => {
    const core = new B4WorkCore(":memory:");
    try {
      const { space: home } = core.createSpace({ name: "Home", template: "life_area" });
      const { space: secret } = core.createSpace({ name: "Secret", template: "project" });

      const inScopeTask = core.createItem({
        spaceId: home.id,
        title: "Call clinic reception",
        scheduledFor: "2027-01-04",
      });
      const outOfScopeTask = core.createItem({
        spaceId: secret.id,
        title: "CONFIDENTIAL_OTHER_SPACE_TASK",
        scheduledFor: "2027-01-04",
      });

      // Exact dentist example from issue #79
      const dentist = core.createItem({
        spaceId: home.id,
        title: "Dentist",
        scheduledFor: "2027-01-05",
        estimatedMinutes: 45,
        daySlot: "morning",
        description: ["## Bring", "- [ ] **Insurance** card", "- see [[Teeth]]"].join("\n"),
      });

      // Rich Markdown note exercising all formatting, links, mentions, non-Latin, emoji, and metadata
      const rich = core.createItem({
        spaceId: home.id,
        title: "Trip prep ✈️",
        scheduledFor: "2027-01-06",
        priority: "high",
        estimatedMinutes: 90,
        daySlot: "afternoon",
        description: [
          "# Checklist",
          "- [x] Book **flights** and _hotel_",
          "- [ ] Pack ~~old~~ new `passport_case` 🧳",
          "  - [ ] Check [airline portal](https://air.example.com/my_trips)",
          `- Confirm [Old title](b4work://item/${inScopeTask.id}) and \`task:${inScopeTask.id.slice(0, 8)}\``,
          `- Out of scope legacy \`task:${outOfScopeTask.id.slice(0, 8)}\``,
          "- Notes in [[Travel|Packing list]] & [[Visas#Europe]]",
          "- Запись, проверка &amp; 日本語テスト",
          "",
          "> [!NOTE] Arrive 2 hours early; check terminal B.",
        ].join("\n"),
      });

      const twoHourEvening = core.createItem({
        spaceId: home.id,
        title: "Cook dinner",
        scheduledFor: "2027-01-07",
        estimatedMinutes: 120,
        daySlot: "evening",
      });

      // Export scoped strictly to Home so Secret titles cannot leak via legacy `task:` mentions
      const ics = core.exportCalendarIcs({ spaceId: home.id, summaryOnly: false });
      for (const pl of ics.split("\r\n")) {
        expect(Buffer.byteLength(pl, "utf8")).toBeLessThanOrEqual(75);
        expect(pl).not.toContain("\uFFFD");
      }

      const events = parseIcsEvents(ics);
      const byUid = (uid: string) => events.find((e) => e.uid === uid);

      // Dentist event matches issue #79 plain text and plain-word metadata
      const dentistDesc = byUid(`b4work-item-${dentist.id}@local`)?.description ?? "";
      expect(dentistDesc).toBe(
        [
          "Space: Home",
          "Estimate: 45 min",
          "Time of day: Morning",
          "",
          "Bring",
          "☐ Insurance card",
          "• see Teeth",
        ].join("\n"),
      );
      expect(dentistDesc).not.toContain("##");
      expect(dentistDesc).not.toContain("**");
      expect(dentistDesc).not.toContain("[[");
      expect(dentistDesc).not.toContain("~45m");

      // Rich Markdown event
      const richDesc = byUid(`b4work-item-${rich.id}@local`)?.description ?? "";
      expect(richDesc).toBe(
        [
          "Space: Home",
          "Priority: High",
          "Estimate: 1 hr 30 min",
          "Time of day: Afternoon",
          "",
          "Checklist",
          "☑ Book flights and hotel",
          "☐ Pack old new passport_case 🧳",
          "  ☐ Check airline portal (https://air.example.com/my_trips)",
          "• Confirm Call clinic reception and Call clinic reception",
          "• Out of scope legacy …",
          "• Notes in Packing list & Visas",
          "• Запись, проверка & 日本語テスト",
          "",
          "Arrive 2 hours early; check terminal B.",
        ].join("\n"),
      );
      expect(richDesc).not.toContain("CONFIDENTIAL_OTHER_SPACE_TASK");
      expect(richDesc).not.toContain("b4work://item/");

      // 2 hr + Evening formatting
      expect(byUid(`b4work-item-${twoHourEvening.id}@local`)?.description).toBe(
        ["Space: Home", "Estimate: 2 hr", "Time of day: Evening"].join("\n"),
      );
    } finally {
      core.close();
    }
  });

  it("formats plain durations and handles edge-case and adversarial Markdown in linear time", () => {
    expect([5, 45, 60, 90, 120, 150].map(formatPlainDuration)).toEqual([
      "5 min",
      "45 min",
      "1 hr",
      "1 hr 30 min",
      "2 hr",
      "2 hr 30 min",
    ]);

    const md = [
      "Section title",
      "---",
      "<!-- hidden single line -->",
      "<!--",
      "hidden multi-line",
      "-->",
      "Keep `code_with_underscores`, 5 * 4 * 3, and TOP_SECRET_PRIVATE_NOTE.",
      "Links: [https://example.com](https://example.com), [File](/files/a.png), ![Map](/files/map.png), <https://example.com/_x_>.",
      "",
      "| Item | Note |",
      "| --- | --- |",
      "| **Rent** | [[Home\\|Lease]] |",
      "",
      "```sh",
      'echo "**raw in code**"',
      "```",
      "",
      "1. [ ] First numbered box",
      "2. Plain **second** step",
    ].join("\n");

    expect(markdownToPlainText(md)).toBe(
      [
        "Section title",
        "Keep code_with_underscores, 5 * 4 * 3, and TOP_SECRET_PRIVATE_NOTE.",
        "Links: https://example.com, File, Map, https://example.com/_x_.",
        "",
        "Item, Note",
        "Rent, Lease",
        "",
        'echo "**raw in code**"',
        "",
        "1. ☐ First numbered box",
        "2. Plain second step",
      ].join("\n"),
    );

    // Pathological inputs stay strictly linear and fast
    const deepQuote = `${"> ".repeat(5000)}- [x] **Done**`;
    const repeatedEmphasis = "*_a".repeat(20_000);
    const started = performance.now();
    expect(markdownToPlainText(deepQuote)).toBe("☑ Done");
    expect(markdownToPlainText(repeatedEmphasis, { maxLength: 2000 }).length).toBeLessThanOrEqual(
      2000,
    );
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("exports full multi-day DTEND spans (including projected repeats), STATUS:CANCELLED with [Canceled], cycle dateKey from now, and projected repeats landing on dueAt", () => {
    // Core clock is Dec 18, while exportCalendarIcs will also be called with an explicit `now` on Dec 25
    const dec18 = new Date(2026, 11, 18, 12, 0, 0);
    const dec25 = new Date(2026, 11, 25, 12, 0, 0);
    const core = new B4WorkCore(":memory:", { clock: () => dec18 });
    try {
      const { space: work, statuses } = core.createSpace({ name: "Work", template: "project" });
      const canceledStatus = statuses.find((s) => s.group === "canceled");
      expect(canceledStatus).toBeDefined();

      // 1. Multi-day all-day item (Jan 4..Jan 8 inclusive -> exclusive DTEND Jan 9) with monthly repeat
      const trip = core.createItem({
        spaceId: work.id,
        title: "Offsite week",
        scheduledFor: "2027-01-04",
        meta: { endDate: "2027-01-08" },
        repeatRule: { frequency: "monthly", interval: 1, from: "scheduled" },
      });

      // 2. Multi-day timed item (Jan 12 09:00 .. Jan 13 17:00)
      const course = core.createItem({
        spaceId: work.id,
        title: "Workshop",
        scheduledFor: "2027-01-12",
        meta: { endDate: "2027-01-13", startTime: "09:00", endTime: "17:00" },
      });

      // 3. Canceled item with both scheduledFor and dueAt
      const canceled = core.createItem({
        spaceId: work.id,
        title: "Dropped campaign",
        scheduledFor: "2027-01-02",
        dueAt: "2027-01-03T23:59:59.000Z",
      });
      core.updateItem(canceled.id, { statusId: canceledStatus?.id });

      // 4. Timed repeating item scheduled Jan 20 09:00 with dueAt Jan 22 (daily repeat lands on Jan 22!)
      const standup = core.createItem({
        spaceId: work.id,
        title: "Daily release check",
        scheduledFor: "2027-01-20",
        dueAt: "2027-01-22T23:59:59.000Z",
        meta: { startTime: "09:00" },
        estimatedMinutes: 30,
        repeatRule: { frequency: "daily", interval: 1, from: "scheduled" },
      });

      // 5. Cycle ending Dec 20: active on Dec 18, completed on Dec 25!
      core.createCycle({
        spaceId: work.id,
        name: "Mid-Dec Sprint",
        startDate: "2026-12-10",
        endDate: "2026-12-20",
        status: "active",
      });

      const extractBlocks = (ics: string) =>
        ics
          .replace(/\r\n /g, "")
          .split("BEGIN:VEVENT\r\n")
          .slice(1)
          .map((chunk) => chunk.split("END:VEVENT")[0] ?? "");

      const icsDec18 = core.exportCalendarIcs({ now: dec18, includeCompleted: true });
      const blocksDec18 = extractBlocks(icsDec18);
      const blockByUid = (blocks: string[], uid: string) =>
        blocks.find((b) => b.includes(`UID:${uid}\r\n`)) ?? "";

      // Multi-day all-day item + projected monthly repeat preserve full 5-day exclusive DTEND
      const tripCurrent = blockByUid(blocksDec18, `b4work-item-${trip.id}@local`);
      expect(tripCurrent).toContain("DTSTART;VALUE=DATE:20270104\r\n");
      expect(tripCurrent).toContain("DTEND;VALUE=DATE:20270109\r\n");
      const tripProjected = blockByUid(
        blocksDec18,
        `b4work-item-${trip.id}-repeat-2027-02-04@local`,
      );
      expect(tripProjected).toContain("DTSTART;VALUE=DATE:20270204\r\n");
      expect(tripProjected).toContain("DTEND;VALUE=DATE:20270209\r\n");

      // Multi-day timed item exports full start->end date-time span
      const courseBlock = blockByUid(blocksDec18, `b4work-item-${course.id}@local`);
      expect(courseBlock).toContain("DTSTART:20270112T090000\r\n");
      expect(courseBlock).toContain("DTEND:20270113T170000\r\n");

      // Canceled item emits [Canceled] prefix and STATUS:CANCELLED on both scheduled & due VEVENTs
      const canceledSched = blockByUid(blocksDec18, `b4work-item-${canceled.id}@local`);
      expect(canceledSched).toContain("SUMMARY:[Canceled] Dropped campaign\r\n");
      expect(canceledSched).toContain("STATUS:CANCELLED\r\n");
      const canceledDue = blockByUid(blocksDec18, `b4work-due-${canceled.id}@local`);
      expect(canceledDue).toContain("SUMMARY:[Canceled] [Due] Dropped campaign\r\n");
      expect(canceledDue).toContain("STATUS:CANCELLED\r\n");
      // Omitted when includeCompleted is false
      expect(core.exportCalendarIcs({ now: dec18, includeCompleted: false })).not.toContain(
        "Dropped campaign",
      );

      // Projected timed repeat landing on current item's dueAt (Jan 22) is NOT dropped!
      const standupDue = blockByUid(blocksDec18, `b4work-due-${standup.id}@local`);
      expect(standupDue).toContain("DTSTART;VALUE=DATE:20270122\r\n");
      expect(standupDue).toContain("SUMMARY:[Due] Daily release check\r\n");
      const standupJan22 = blockByUid(
        blocksDec18,
        `b4work-item-${standup.id}-repeat-2027-01-22@local`,
      );
      expect(standupJan22).toContain("DTSTART:20270122T090000\r\n");
      expect(standupJan22).toContain("DTEND:20270122T093000\r\n");
      expect(standupJan22).toContain("SUMMARY:↻ Daily release check\r\n");

      // Cycle status date uses `todayKey` from `options.now`: active on Dec 18, completed on Dec 25!
      expect(icsDec18).toContain("[Cycle] Work: Mid-Dec Sprint");
      const icsDec25 = core.exportCalendarIcs({ now: dec25 });
      expect(icsDec25).not.toContain("[Cycle] Work: Mid-Dec Sprint");
    } finally {
      core.close();
    }
  });
});
