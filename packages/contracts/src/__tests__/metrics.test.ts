import { describe, expect, it } from "vitest";
import { DateKeySchema, diffDateKeys, isDateKey, MAX_DATE_KEY, MIN_DATE_KEY } from "../index.ts";
import { dateKeysInRange, MAX_METRICS_DAYS } from "../metrics.ts";

describe("metrics date range and DateKey bounds", () => {
  it("guards dateKeysInRange with maxDays before allocating unbounded arrays", () => {
    expect(dateKeysInRange("2026-12-01", "2026-12-03", 7)).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
    ]);
    expect(dateKeysInRange("2026-12-10", "2026-12-01", 7)).toEqual([]);
    expect(dateKeysInRange("2026-01-01", "2026-12-31", 365)).toHaveLength(365);

    const t0 = performance.now();
    expect(() => dateKeysInRange("1900-01-01", "2100-12-31", MAX_METRICS_DAYS)).toThrow(RangeError);
    expect(() => dateKeysInRange("0001-01-01", "9999-12-31", MAX_METRICS_DAYS)).toThrow(RangeError);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  it("bounds DateKeySchema and isDateKey to 1900-01-01..2100-12-31 and handles ancient diffDateKeys cleanly", () => {
    for (const valid of [
      MIN_DATE_KEY,
      "1970-01-01",
      "2024-02-29",
      "2026-12-22",
      "2099-12-31",
      MAX_DATE_KEY,
    ]) {
      expect(DateKeySchema.safeParse(valid).success, valid).toBe(true);
      expect(isDateKey(valid), valid).toBe(true);
    }

    for (const invalid of [
      "0001-01-01",
      "0100-01-01",
      "1899-12-31",
      "2101-01-01",
      "2999-12-31",
      "9999-12-31",
      "2026-02-29",
      "2100-02-29",
      "not-a-date",
    ]) {
      expect(DateKeySchema.safeParse(invalid).success, invalid).toBe(false);
      expect(isDateKey(invalid), invalid).toBe(false);
    }

    // diffDateKeys must not wrap years 0..99 into 1900..1999 via Date.UTC
    expect(diffDateKeys("0050-01-01", "2026-12-22")).toBeGreaterThan(700_000);
    expect(diffDateKeys("0100-01-01", "2026-12-22")).toBeGreaterThan(700_000);
  });
});
