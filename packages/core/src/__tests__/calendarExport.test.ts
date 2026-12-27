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
      expect(() => core.exportCalendarIcs()).toThrow(/disabled/i);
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
});
