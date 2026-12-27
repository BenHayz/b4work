import { describe, expect, it } from "vitest";
import {
  describeWholeNumberError,
  formatNumberDisplay,
  formatNumberError,
  parseNumber,
  parseWholeNumber,
} from "../lib/numbers.ts";

describe("parseNumber", () => {
  it("treats empty or whitespace-only text as null", () => {
    expect(parseNumber("")).toEqual({ ok: true, value: null });
    expect(parseNumber("   \t ")).toEqual({ ok: true, value: null });
  });

  it("parses plain, signed, decimal, and grouped numbers", () => {
    const cases: Array<[string, number]> = [
      ["0", 0],
      ["-0", 0],
      ["+0", 0],
      ["300", 300],
      ["2026", 2026],
      ["-42.5", -42.5],
      ["\u221242.5", -42.5],
      ["+42.5", 42.5],
      [".5", 0.5],
      [",5", 0.5],
      ["-.5", -0.5],
      ["12.5", 12.5],
      ["12,5", 12.5],
      ["1,250.50", 1250.5],
      ["1.250,50", 1250.5],
      ["1 250,50", 1250.5],
      ["1 250.50", 1250.5],
      ["1\u00a0250,50", 1250.5],
      ["1\u202f250,50", 1250.5],
      ["1'250.50", 1250.5],
      ["1\u2019250.50", 1250.5],
      ["1,000,000", 1_000_000],
      ["1.000.000", 1_000_000],
      ["1 000 000", 1_000_000],
      ["-1,250.50", -1250.5],
      ["-1.250,50", -1250.5],
      ["123456789012345", 123456789012345],
      ["12345678901234.5", 12345678901234.5],
      ["0.123456789012345", 0.123456789012345],
      ["1.5000000000000000", 1.5],
      ["0000000000000005", 5],
    ];
    for (const [input, expected] of cases) {
      const result = parseNumber(input, { locale: "en-US" });
      expect(result, `for "${input}"`).toEqual({ ok: true, value: expected });
    }
    const negZero = parseNumber("-0");
    expect(negZero.ok && Object.is(negZero.value, -0)).toBe(false);
  });

  it("strips at most one optional currency, percent, or short trailing unit", () => {
    const cases: Array<[string, number]> = [
      ["€ 300", 300],
      ["€300", 300],
      ["300 €", 300],
      ["500 €", 500],
      ["$1,250.50", 1250.5],
      ["-$1,250.50", -1250.5],
      ["$-1,250.50", -1250.5],
      ["-€ 300", -300],
      ["€ -300", -300],
      ["£99.95", 99.95],
      ["¥12,500", 12500],
      ["CHF 1'250.50", 1250.5],
      ["EUR 300", 300],
      ["300 EUR", 300],
      ["USD 1,250", 1250],
      ["GBP 42", 42],
      ["US$ 50", 50],
      ["25%", 25],
      ["12,5 %", 12.5],
      ["10x", 10],
      ["10 x", 10],
      ["10×", 10],
      ["5 kg", 5],
      ["5kg", 5],
      ["2.5 h", 2.5],
      ["30 min", 30],
      ["3 hours", 3],
      ["20 °C", 20],
      ["15 m²", 15],
    ];
    for (const [input, expected] of cases) {
      expect(parseNumber(input, { locale: "en-US" }), `for "${input}"`).toEqual({
        ok: true,
        value: expected,
      });
    }
  });

  it("uses the locale only for ambiguous single-separator 3-digit shapes", () => {
    // English: comma is thousands, dot is decimal
    expect(parseNumber("1,250", { locale: "en-US" })).toEqual({ ok: true, value: 1250 });
    expect(parseNumber("1.250", { locale: "en-US" })).toEqual({ ok: true, value: 1.25 });
    // biome-ignore lint/suspicious/noApproximativeNumericConstant: literal 3-decimal example from issue #246
    expect(parseNumber("3.141", { locale: "en-US" })).toEqual({ ok: true, value: 3.141 });
    expect(parseNumber("2.500 kg", { locale: "en-US" })).toEqual({ ok: true, value: 2.5 });

    // German: dot is thousands, comma is decimal
    expect(parseNumber("1.250", { locale: "de-DE" })).toEqual({ ok: true, value: 1250 });
    expect(parseNumber("1,250", { locale: "de-DE" })).toEqual({ ok: true, value: 1.25 });
    expect(parseNumber("12.500", { locale: "de-DE" })).toEqual({ ok: true, value: 12500 });

    // French: narrow space is thousands, comma is decimal
    expect(parseNumber("1 250", { locale: "fr-FR" })).toEqual({ ok: true, value: 1250 });
    expect(parseNumber("1,250", { locale: "fr-FR" })).toEqual({ ok: true, value: 1.25 });
    expect(parseNumber("1.250", { locale: "fr-FR" })).toEqual({ ok: true, value: 1.25 });

    // Swiss German: apostrophe is thousands, dot is decimal
    expect(parseNumber("1'250", { locale: "de-CH" })).toEqual({ ok: true, value: 1250 });
    expect(parseNumber("1.250", { locale: "de-CH" })).toEqual({ ok: true, value: 1.25 });

    // Leading 0 or 4+ leading digits are ALWAYS decimals in every locale
    for (const locale of ["en-US", "de-DE", "fr-FR", "de-CH"]) {
      expect(parseNumber("0.250", { locale })).toEqual({ ok: true, value: 0.25 });
      expect(parseNumber("0,250", { locale })).toEqual({ ok: true, value: 0.25 });
      expect(parseNumber("1234.567", { locale })).toEqual({ ok: true, value: 1234.567 });
      expect(parseNumber("1234,567", { locale })).toEqual({ ok: true, value: 1234.567 });
      // Mixed separators are unambiguous regardless of locale
      expect(parseNumber("1,250.50", { locale })).toEqual({ ok: true, value: 1250.5 });
      expect(parseNumber("1.250,50", { locale })).toEqual({ ok: true, value: 1250.5 });
    }
  });

  it("rejects approximations, words, fractions, malformed separators, and multiple units", () => {
    const invalid = [
      "ca. 500",
      "approx 500",
      "~500",
      "est 500",
      "5 hundred",
      "5 thousand",
      "5 million",
      "5k",
      "5M",
      "42e",
      "1e5",
      "1/2",
      "1,2,3",
      "1.2.3",
      "1,23.45",
      "1,250.50.0",
      "1 25",
      "1 250 50",
      "0,250.50",
      "0 250",
      "abc",
      "€",
      "%",
      "-",
      "+",
      ".",
      ",",
      "--5",
      "+-5",
      "-€ -5",
      "€ 300 €",
      "$ 300 kg",
      "300 € kg",
      "5 kg net",
      "50% €",
      "500.",
      "500,",
      "500 ca.",
      "NaN",
      "Infinity",
      "-Infinity",
      "5\n6",
      "5\nkg",
    ];
    for (const input of invalid) {
      expect(parseNumber(input, { locale: "en-US" }), `for "${input}"`).toEqual({
        ok: false,
        reason: "not_a_number",
      });
    }
  });

  it("refuses numbers with more than 15 significant digits instead of silently rounding", () => {
    const tooLong = [
      "1234567890123456",
      "9999999999999999",
      "12345678901234.56",
      "0.1234567890123456",
      "1,234,567,890,123,456",
      "0.0000000000000001",
    ];
    for (const input of tooLong) {
      expect(parseNumber(input, { locale: "en-US" }), `for "${input}"`).toEqual({
        ok: false,
        reason: "too_many_digits",
      });
    }
  });
});

describe("formatNumberDisplay", () => {
  it("groups only from five integer digits on so years and 4-digit amounts stay plain", () => {
    expect(formatNumberDisplay(300, { locale: "en-US" })).toBe("300");
    expect(formatNumberDisplay(2026, { locale: "en-US" })).toBe("2026");
    expect(formatNumberDisplay(1250.5, { locale: "en-US" })).toBe("1250.5");
    expect(formatNumberDisplay(9999.99, { locale: "en-US" })).toBe("9999.99");
    expect(formatNumberDisplay(10000, { locale: "en-US" })).toBe("10,000");
    expect(formatNumberDisplay(12500, { locale: "en-US" })).toBe("12,500");
    expect(formatNumberDisplay(12500.5, { locale: "en-US" })).toBe("12,500.5");
    expect(formatNumberDisplay(-2026, { locale: "en-US" })).toBe("-2026");
    expect(formatNumberDisplay(-12500, { locale: "en-US" })).toBe("-12,500");
    expect(formatNumberDisplay(-0, { locale: "en-US" })).toBe("0");

    expect(formatNumberDisplay(2026, { locale: "de-DE" })).toBe("2026");
    expect(formatNumberDisplay(1250.5, { locale: "de-DE" })).toBe("1250,5");
    expect(formatNumberDisplay(12500, { locale: "de-DE" })).toBe("12.500");
    expect(formatNumberDisplay(12500.5, { locale: "de-DE" })).toBe("12.500,5");
  });
});

describe("formatNumberError", () => {
  it("writes a clear sentence in the panel and a short note in table cells", () => {
    expect(formatNumberError("ca. 500", "not_a_number", "300", false)).toBe(
      "“ca. 500” isn't a number. It's still 300.",
    );
    expect(formatNumberError("ca. 500", "not_a_number", "", false)).toBe(
      "“ca. 500” isn't a number.",
    );
    expect(formatNumberError("1234567890123456", "too_many_digits", "300", false)).toBe(
      "“1234567890123456” has too many digits. It's still 300.",
    );
    expect(formatNumberError("ca. 500", "not_a_number", "300", true)).toBe(
      "Not a number (still 300)",
    );
    expect(formatNumberError("ca. 500", "not_a_number", "", true)).toBe("Not a number");
    expect(formatNumberError("1234567890123456", "too_many_digits", "300", true)).toBe(
      "Too many digits (still 300)",
    );
  });
});

describe("parseWholeNumber", () => {
  it("accepts whole numbers in range and rejects everything else", () => {
    const range = { min: 1, max: 240 };
    expect(parseWholeNumber("1", range)).toEqual({ ok: true, value: 1 });
    expect(parseWholeNumber(" 45 ", range)).toEqual({ ok: true, value: 45 });
    expect(parseWholeNumber("240", range)).toEqual({ ok: true, value: 240 });

    expect(parseWholeNumber("", range)).toEqual({ ok: false, reason: "empty" });
    expect(parseWholeNumber("0", range)).toEqual({ ok: false, reason: "out_of_range" });
    expect(parseWholeNumber("241", range)).toEqual({ ok: false, reason: "out_of_range" });
    expect(parseWholeNumber("99999999999999999", range)).toEqual({
      ok: false,
      reason: "out_of_range",
    });
    expect(parseWholeNumber("-5", range)).toEqual({ ok: false, reason: "not_a_whole_number" });
    expect(parseWholeNumber("12.5", range)).toEqual({ ok: false, reason: "not_a_whole_number" });
    expect(parseWholeNumber("abc", range)).toEqual({ ok: false, reason: "not_a_whole_number" });
    expect(parseWholeNumber("1e2", range)).toEqual({ ok: false, reason: "not_a_whole_number" });
    expect(describeWholeNumberError(range)).toBe("Enter a whole number from 1 to 240.");
  });
});
