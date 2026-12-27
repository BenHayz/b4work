import { describe, expect, it } from "vitest";
import { describeImportDueTimeNote } from "../importPreview.ts";
import {
  BulkUpdateItemPatchSchema,
  CreateItemInputSchema,
  INVALID_DUE_DATE_MESSAGE,
  InstantiateItemTemplateInputSchema,
  normalizeDueAtToDayIso,
  shiftIsoByDays,
  UpdateItemInputSchema,
} from "../index.ts";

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

describe("Due date normalization to day-only (#31)", () => {
  it("normalizes UTC, offset, bare, plain, and canonical due dates under America/Los_Angeles", () => {
    withTimeZone("America/Los_Angeles", () => {
      expect(normalizeDueAtToDayIso("2026-12-30")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: false,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T23:59:59.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: false,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T23:59:59Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: false,
      });

      // Explicit UTC instants resolve to local calendar day in Los Angeles
      expect(normalizeDueAtToDayIso("2026-12-30T17:00:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-31T01:00:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-31T07:59:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-31T01:00:00z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-31 01:00:00 UTC")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });

      // Explicit numeric offsets keep the written calendar day
      expect(normalizeDueAtToDayIso("2026-12-30T17:00:00-08:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T09:00:00+11:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T23:00:00+00:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });

      // Bare datetimes without a zone keep the written calendar day
      expect(normalizeDueAtToDayIso("2026-12-30 17:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T17:00:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-30 9:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
    });
  });

  it("normalizes UTC, offset, bare, plain, and canonical due dates under Australia/Sydney and Pacific/Auckland", () => {
    withTimeZone("Australia/Sydney", () => {
      // Canonical B4Work due dates must NEVER drift forward to Dec 31 in east-of-UTC zones
      expect(normalizeDueAtToDayIso("2026-12-30T23:59:59.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: false,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T23:59:59Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: false,
      });

      // Sydney morning (Dec 30 09:00 & 10:59 AEDT) is Dec 29 in UTC -> local day Dec 30
      expect(normalizeDueAtToDayIso("2026-12-29T22:00:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-29T23:59:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-30T01:00:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });

      // Explicit numeric offset keeps its written day even on a computer in Sydney
      expect(normalizeDueAtToDayIso("2026-12-30T17:00:00-08:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
      expect(normalizeDueAtToDayIso("2026-12-30 17:00")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
    });

    withTimeZone("Pacific/Auckland", () => {
      expect(normalizeDueAtToDayIso("2026-12-30T23:59:59.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: false,
      });
      expect(normalizeDueAtToDayIso("2026-12-29T20:00:00.000Z")).toEqual({
        dueAt: "2026-12-30T23:59:59.000Z",
        hadTimeOfDay: true,
      });
    });
  });

  it("rejects malformed due dates and returns a helpful example message from API schemas", () => {
    for (const invalid of [
      "",
      "   ",
      "2026-02-30",
      "2026-02-30T10:00:00Z",
      "2026-13-01",
      "2026-12-25T25:00:00Z",
      "2026-12-25T10:60:00Z",
      "2026-12-25T10:00:00+15:00",
      "2026-12-25T10:00:00+14:30",
      "2026-12-25T9:00:00Z",
      "tomorrow",
      "not-a-date",
    ]) {
      expect(normalizeDueAtToDayIso(invalid)).toBeNull();
    }

    const createBad = CreateItemInputSchema.safeParse({ title: "Pay taxes", dueAt: "tomorrow" });
    expect(createBad.success).toBe(false);
    expect(createBad.error?.issues[0]?.message).toBe(INVALID_DUE_DATE_MESSAGE);
    expect(createBad.error?.issues[0]?.message).toContain("YYYY-MM-DD");
    expect(createBad.error?.issues[0]?.message).toContain("2026-12-30");

    const updateBad = UpdateItemInputSchema.safeParse({ dueAt: "2026-02-30" });
    expect(updateBad.success).toBe(false);
    expect(updateBad.error?.issues[0]?.message).toBe(INVALID_DUE_DATE_MESSAGE);

    const createPlain = CreateItemInputSchema.parse({ title: "Pay taxes", dueAt: "2026-12-30" });
    expect(createPlain.dueAt).toBe("2026-12-30T23:59:59.000Z");

    const bulkPlain = BulkUpdateItemPatchSchema.parse({ dueAt: "2026-12-30" });
    expect(bulkPlain.dueAt).toBe("2026-12-30T23:59:59.000Z");

    const templatePlain = InstantiateItemTemplateInputSchema.parse({
      spaceId: "sp-1",
      templateId: "tpl-1",
      dueAt: "2026-12-30",
    });
    expect(templatePlain.dueAt).toBe("2026-12-30T23:59:59.000Z");

    expect(CreateItemInputSchema.parse({ title: "No due", dueAt: null }).dueAt).toBeNull();
    expect(CreateItemInputSchema.parse({ title: "Omitted due" }).dueAt).toBeUndefined();
  });

  it("shifts due dates cleanly by calendar days without UTC-offset drift", () => {
    for (const tz of ["America/Los_Angeles", "Australia/Sydney"]) {
      withTimeZone(tz, () => {
        expect(shiftIsoByDays("2026-12-30T23:59:59.000Z", 7)).toBe("2027-01-06T23:59:59.000Z");
        expect(shiftIsoByDays("2026-12-30T17:00:00-08:00", 7)).toBe("2027-01-06T23:59:59.000Z");
        expect(shiftIsoByDays("2026-12-30", 7)).toBe("2027-01-06T23:59:59.000Z");
      });
    }
  });

  it("formats the quiet import preview note for normalized due times", () => {
    expect(describeImportDueTimeNote(undefined)).toBeNull();
    expect(describeImportDueTimeNote(0)).toBeNull();
    expect(describeImportDueTimeNote(1)).toBe(
      "1 due date had a time of day; B4Work keeps the day.",
    );
    expect(describeImportDueTimeNote(3)).toBe(
      "3 due dates had a time of day; B4Work keeps the day.",
    );
  });
});
