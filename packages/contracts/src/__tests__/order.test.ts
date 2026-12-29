import { describe, expect, it } from "vitest";
import { OrderKeySchema } from "../index.ts";
import {
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  isValidOrderKey,
  MAX_ORDER_KEY_LENGTH,
} from "../order.ts";

describe("order keys", () => {
  it("keeps keys short across 1,000 and 100,000 sequential appends", () => {
    let prev: string | null = null;
    let maxLenAt1000 = 0;
    let keyAt1000 = "";

    for (let i = 0; i < 1000; i += 1) {
      const next = generateOrderKeyBetween(prev, null);
      if (prev !== null) {
        expect(next > prev).toBe(true);
      }
      if (next.length > maxLenAt1000) maxLenAt1000 = next.length;
      prev = next;
    }
    keyAt1000 = prev as string;
    expect(maxLenAt1000).toBeLessThanOrEqual(3);
    expect(keyAt1000.length).toBe(3);

    // Continue to 100,000 items total — keys must stay at most 4 characters
    let maxLenAt100k = maxLenAt1000;
    for (let i = 1000; i < 100_000; i += 1) {
      const next = generateOrderKeyBetween(prev, null);
      expect(next > (prev as string)).toBe(true);
      if (next.length > maxLenAt100k) maxLenAt100k = next.length;
      prev = next;
    }
    expect(maxLenAt100k).toBeLessThanOrEqual(4);
  });

  it("keeps keys short across 1,000 sequential prepends", () => {
    let next = generateOrderKeyBetween(null, null);
    let maxLen = next.length;
    for (let i = 0; i < 1000; i += 1) {
      const prev = generateOrderKeyBetween(null, next);
      expect(prev < next).toBe(true);
      if (prev.length > maxLen) maxLen = prev.length;
      next = prev;
    }
    expect(maxLen).toBeLessThanOrEqual(3);
  });

  it("steps cleanly across length-prefix boundaries in both directions", () => {
    expect(generateOrderKeyBetween(null, null)).toBe("aV");
    expect(generateOrderKeyBetween("ay", null)).toBe("az");
    expect(generateOrderKeyBetween("az", null)).toBe("b00");
    expect(generateOrderKeyBetween("b00", null)).toBe("b01");
    expect(generateOrderKeyBetween("bzz", null)).toBe("c000");

    expect(generateOrderKeyBetween(null, "aV")).toBe("aU");
    expect(generateOrderKeyBetween(null, "a1")).toBe("a0");
    expect(generateOrderKeyBetween(null, "a0")).toBe("Zz");
    expect(generateOrderKeyBetween(null, "Z0")).toBe("Yzz");

    expect(generateOrderKeyBetween("Zz", null)).toBe("a0");
    expect(generateOrderKeyBetween("Yzz", null)).toBe("Z0");

    // Between adjacent prefix boundaries
    const betweenAzAndB00 = generateOrderKeyBetween("az", "b00");
    expect(betweenAzAndB00 > "az" && betweenAzAndB00 < "b00").toBe(true);

    const betweenZzAndA0 = generateOrderKeyBetween("Zz", "a0");
    expect(betweenZzAndA0 > "Zz" && betweenZzAndA0 < "a0").toBe(true);
  });

  it("stays backward compatible with all legacy B4Work keys including long az... keys", () => {
    const legacyLong68 = `a${"z".repeat(66)}V`;
    const legacyLong996 = `a${"z".repeat(994)}V`;

    // Appending after any legacy "az..." key jumps cleanly to "b00" (3 chars)
    const after68 = generateOrderKeyBetween(legacyLong68, null);
    expect(after68).toBe("b00");
    expect(after68 > legacyLong68).toBe(true);

    const after996 = generateOrderKeyBetween(legacyLong996, null);
    expect(after996).toBe("b00");
    expect(after996 > legacyLong996).toBe(true);

    // Prepending before a legacy "a0000V" key yields short "a0"
    const beforeLegacyZero = generateOrderKeyBetween(null, "a0000V");
    expect(beforeLegacyZero).toBe("a0");
    expect(beforeLegacyZero < "a0000V").toBe(true);

    // Inserting between a legacy long key and a new key picks an integer when available
    const betweenLegacyAndB01 = generateOrderKeyBetween(legacyLong68, "b01");
    expect(betweenLegacyAndB01).toBe("b00");
    expect(betweenLegacyAndB01 > legacyLong68 && betweenLegacyAndB01 < "b01").toBe(true);

    // Inserting between two adjacent legacy fractional keys stays strictly ordered
    const legacyA = `a${"z".repeat(66)}F`;
    const legacyB = `a${"z".repeat(66)}V`;
    const mid = generateOrderKeyBetween(legacyA, legacyB);
    expect(mid > legacyA && mid < legacyB).toBe(true);
  });

  it("handles non-standard manual keys and extreme integer bounds safely", () => {
    // Non-standard short keys from legacy tests or manual API calls
    for (const key of ["b0", "zz", "p000", "a10"]) {
      const after = generateOrderKeyBetween(key, null);
      expect(after > key).toBe(true);
      const afterTwo = generateOrderKeyBetween(after, null);
      expect(afterTwo > after).toBe(true);
    }

    const betweenStandardAndManual = generateOrderKeyBetween("aV", "zz");
    expect(betweenStandardAndManual > "aV" && betweenStandardAndManual < "zz").toBe(true);

    const betweenManuals = generateOrderKeyBetween("b0", "b1");
    expect(betweenManuals > "b0" && betweenManuals < "b1").toBe(true);

    // Extreme upper and lower integer bounds never fail
    const largest = `z${"z".repeat(26)}`;
    const pastLargest = generateOrderKeyBetween(largest, null);
    expect(pastLargest > largest).toBe(true);

    const nearSmallest = `A${"0".repeat(25)}1`;
    const belowNearSmallest = generateOrderKeyBetween(null, nearSmallest);
    expect(belowNearSmallest < nearSmallest).toBe(true);
    const belowAgain = generateOrderKeyBetween(null, belowNearSmallest);
    expect(belowAgain < belowNearSmallest).toBe(true);
  });

  it("keeps batch keys short for append, prepend, and colliding-run re-keying", () => {
    const appended = generateOrderKeysBetween(null, null, 1000);
    expect(appended).toHaveLength(1000);
    for (let i = 1; i < appended.length; i += 1) {
      expect((appended[i] as string) > (appended[i - 1] as string)).toBe(true);
    }
    expect(Math.max(...appended.map((k) => k.length))).toBeLessThanOrEqual(3);

    const prepended = generateOrderKeysBetween(null, "aV", 1000);
    expect(prepended).toHaveLength(1000);
    expect((prepended[prepended.length - 1] as string) < "aV").toBe(true);
    for (let i = 1; i < prepended.length; i += 1) {
      expect((prepended[i] as string) > (prepended[i - 1] as string)).toBe(true);
    }
    expect(Math.max(...prepended.map((k) => k.length))).toBeLessThanOrEqual(3);

    // Re-keying 200 items squeezed between adjacent "aV" and "aW" uses balanced splits
    const squeezed = generateOrderKeysBetween("aV", "aW", 200);
    expect(squeezed).toHaveLength(200);
    expect((squeezed[0] as string) > "aV").toBe(true);
    expect((squeezed[squeezed.length - 1] as string) < "aW").toBe(true);
    for (let i = 1; i < squeezed.length; i += 1) {
      expect((squeezed[i] as string) > (squeezed[i - 1] as string)).toBe(true);
    }
    expect(Math.max(...squeezed.map((k) => k.length))).toBeLessThanOrEqual(6);
  });

  it("rejects reversed bounds, invalid characters, and impossible trailing-zero intervals", () => {
    expect(() => generateOrderKeyBetween("aW", "aV")).toThrow();
    expect(() => generateOrderKeyBetween("aV", "aV")).toThrow();
    expect(() => generateOrderKeyBetween("a!", null)).toThrow();
    expect(() => generateOrderKeyBetween("", null)).toThrow();
    expect(() => generateOrderKeyBetween("a1", "a10")).toThrow();
  });

  it("validates OrderKeySchema and isValidOrderKey strictly while allowing up to 1024 chars", () => {
    const longKey = `a${"z".repeat(120)}V`;
    const maxLenKey = `a${"z".repeat(MAX_ORDER_KEY_LENGTH - 2)}V`;
    const overMaxLenKey = `a${"z".repeat(MAX_ORDER_KEY_LENGTH - 1)}V`;

    for (const valid of [
      "a0",
      "aV",
      "az",
      "a0V",
      "a0000V",
      "b00",
      "b10",
      "bzz",
      "b00V",
      "c000",
      "Z0",
      "Zz",
      "Y00",
      "Y10",
      `A${"0".repeat(25)}1`,
      `A${"0".repeat(26)}V`,
      `z${"0".repeat(26)}`,
      longKey,
      maxLenKey,
    ]) {
      expect(isValidOrderKey(valid), valid).toBe(true);
      expect(OrderKeySchema.safeParse(valid).success, valid).toBe(true);
    }

    for (const invalid of [
      "",
      "0",
      "00",
      "000",
      "10",
      "a",
      "b",
      "b0",
      "b1",
      "a00",
      "a10",
      "aV0",
      "b000",
      "c0000",
      "Z00",
      "Z10",
      "Y000",
      `A${"0".repeat(26)}`,
      "a-1",
      "a 1",
      overMaxLenKey,
    ]) {
      expect(isValidOrderKey(invalid), invalid).toBe(false);
      expect(OrderKeySchema.safeParse(invalid).success, invalid).toBe(false);
    }
  });

  it("ensures every generated key satisfies isValidOrderKey and admits valid midpoints", () => {
    const generated: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 300; i += 1) {
      cursor = generateOrderKeyBetween(cursor, null);
      generated.push(cursor);
    }
    let head = generated[0] as string;
    for (let i = 0; i < 300; i += 1) {
      head = generateOrderKeyBetween(null, head);
      generated.unshift(head);
    }
    const dense = generateOrderKeysBetween("aV", "aW", 150);
    const extremeLow = generateOrderKeyBetween(null, `A${"0".repeat(25)}1`);
    const extremeHigh = generateOrderKeyBetween(`z${"z".repeat(26)}`, null);

    for (const key of [...generated, ...dense, extremeLow, extremeHigh]) {
      expect(isValidOrderKey(key), key).toBe(true);
      expect(OrderKeySchema.safeParse(key).success, key).toBe(true);
    }
    for (let i = 1; i < generated.length; i += 1) {
      const mid = generateOrderKeyBetween(generated[i - 1] as string, generated[i] as string);
      expect(isValidOrderKey(mid)).toBe(true);
      expect(mid > (generated[i - 1] as string) && mid < (generated[i] as string)).toBe(true);
    }
  });
});
