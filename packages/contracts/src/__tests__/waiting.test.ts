import { describe, expect, it } from "vitest";
import {
  extractWaitingPeople,
  formatWaitingDuration,
  formatWaitingNote,
  parseWaitingNote,
} from "../waiting.ts";

describe("waiting note helpers", () => {
  it("parses a leading person name before a colon", () => {
    expect(parseWaitingNote("Mr. Kim: sends the numbers")).toEqual({
      person: "Mr. Kim",
      detail: "sends the numbers",
    });
    expect(parseWaitingNote("  Alex (town office) : building permit  ")).toEqual({
      person: "Alex (town office)",
      detail: "building permit",
    });
    expect(parseWaitingNote("Mr. Kim:")).toEqual({
      person: "Mr. Kim",
      detail: "",
    });
    expect(parseWaitingNote("Mr. Kim: see https://example.com/quote")).toEqual({
      person: "Mr. Kim",
      detail: "see https://example.com/quote",
    });
  });

  it("keeps plain notes, URLs, and times without a person prefix as detail only", () => {
    for (const note of [
      "The print shop is working on an offer",
      "Mr. Kim",
      "https://example.com/quote",
      "Check https://example.com/quote",
      "Call at 10:30",
      "mailto:alex@example.com",
      ": missing name",
    ]) {
      expect(parseWaitingNote(note), note).toEqual({ person: null, detail: note });
    }
    expect(parseWaitingNote(null)).toEqual({ person: null, detail: "" });
    expect(parseWaitingNote(undefined)).toEqual({ person: null, detail: "" });
    expect(parseWaitingNote("   ")).toEqual({ person: null, detail: "" });
  });

  it("formats person and detail back into waitingNote cleanly", () => {
    expect(formatWaitingNote("Mr. Kim", "sends the numbers")).toBe("Mr. Kim: sends the numbers");
    expect(formatWaitingNote("Mr. Kim:", "sends the numbers")).toBe("Mr. Kim: sends the numbers");
    expect(formatWaitingNote("  Mr. Kim  ", "")).toBe("Mr. Kim");
    expect(formatWaitingNote("", "sends the numbers")).toBe("sends the numbers");
    expect(formatWaitingNote("  ", "  ")).toBeNull();
    expect(formatWaitingNote(null, undefined)).toBeNull();
  });

  it("formats waiting duration relative to today", () => {
    const today = "2026-12-22";
    expect(formatWaitingDuration("2026-12-22T12:00:00", today)).toBe("since today");
    expect(formatWaitingDuration("2026-12-23T12:00:00", today)).toBe("since today");
    expect(formatWaitingDuration("2026-12-21T12:00:00", today)).toBe("for 1 day");
    expect(formatWaitingDuration("2026-12-14T12:00:00", today)).toBe("for 8 days");
    expect(formatWaitingDuration(null, today)).toBeNull();
    expect(formatWaitingDuration("not-a-date", today)).toBeNull();
  });

  it("extracts distinct person names case-insensitively in alphabetical order", () => {
    expect(
      extractWaitingPeople([
        "Mr. Kim: sends the numbers",
        "mr. kim: quote for the roof",
        "Alex: picks paint color",
        "The print shop is working on an offer",
        "https://example.com/quote",
        null,
        "Town office: permit",
      ]),
    ).toEqual(["Alex", "Mr. Kim", "Town office"]);
  });
});
