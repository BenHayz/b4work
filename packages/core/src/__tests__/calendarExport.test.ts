import { DEFAULT_DAEMON_PORT } from "@b4work/contracts";
import { describe, expect, it } from "vitest";
import { B4WorkCore } from "../b4work.ts";
import { escapeIcsText, foldIcsLine } from "../calendarExport.ts";
import { parseIcsEvents, syncIcsToCore } from "../connectors.ts";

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
});
