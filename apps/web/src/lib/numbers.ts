/**
 * Reads numbers that someone typed, and shows saved numbers clearly without turning years into
 * "2,026" or letting a scroll wheel change an amount.
 */

export type NumberParseErrorReason = "not_a_number" | "too_many_digits";

export type ParseNumberResult =
  | { ok: true; value: number | null }
  | { ok: false; reason: NumberParseErrorReason };

export type ParseWholeNumberResult =
  | { ok: true; value: number }
  | { ok: false; reason: "empty" | "not_a_whole_number" | "out_of_range" };

/** Beyond 15 significant digits a JS number rounds silently, so refuse rather than guess. */
const MAX_SIGNIFICANT_DIGITS = 15;

/** Five integer digits and up get grouping separators; four-digit numbers like years stay plain. */
const GROUPING_THRESHOLD = 10_000;

/** Common ISO-4217 codes that may sit directly before or after an amount. */
const CURRENCY_CODES = new Set([
  "AED",
  "ARS",
  "AUD",
  "BGN",
  "BRL",
  "CAD",
  "CHF",
  "CLP",
  "CNY",
  "COP",
  "CZK",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "HUF",
  "IDR",
  "ILS",
  "INR",
  "ISK",
  "JPY",
  "KRW",
  "MXN",
  "MYR",
  "NOK",
  "NZD",
  "PEN",
  "PHP",
  "PLN",
  "RON",
  "RUB",
  "SAR",
  "SEK",
  "SGD",
  "THB",
  "TRY",
  "TWD",
  "UAH",
  "USD",
  "VND",
  "ZAR",
]);

/** Common longer unit words allowed after a number, in addition to short 1–4 letter units. */
const LONG_UNIT_WORDS = new Set([
  "boxes",
  "cents",
  "dollars",
  "euros",
  "grams",
  "hours",
  "inches",
  "items",
  "jahre",
  "liters",
  "litres",
  "meters",
  "metres",
  "miles",
  "minuten",
  "minutes",
  "monate",
  "months",
  "ounces",
  "packs",
  "pages",
  "pieces",
  "points",
  "pounds",
  "seconds",
  "sekunden",
  "stunden",
  "weeks",
  "wochen",
  "years",
]);

/**
 * Single-letter suffixes that mean a multiplier or scientific notation ("5k", "5M", "42e") rather
 * than a harmless unit label, so stripping them would silently change the amount.
 */
const REJECTED_SINGLE_LETTERS = new Set(["e", "E", "k", "K", "M", "B"]);

/** Short words (1–4 letters) that signal prose, approximations, or arithmetic rather than a unit. */
const NON_UNIT_WORDS = new Set([
  "and",
  "bis",
  "by",
  "ca",
  "drei",
  "each",
  "eins",
  "est",
  "etwa",
  "five",
  "four",
  "halb",
  "half",
  "inf",
  "je",
  "less",
  "max",
  "more",
  "nan",
  "nine",
  "no",
  "none",
  "not",
  "null",
  "oder",
  "of",
  "one",
  "or",
  "over",
  "per",
  "plus",
  "pro",
  "rund",
  "six",
  "ten",
  "to",
  "two",
  "und",
  "vier",
  "von",
  "zehn",
  "zero",
  "zwei",
]);

const HSPACE = "[ \\t\\u00a0\\u202f\\u2009]";
const LEADING_CURRENCY_SYMBOL = new RegExp(`^(?:(?:US|CA|AU|NZ|HK|S|R)?\\p{Sc})${HSPACE}*`, "u");
const LEADING_CURRENCY_CODE = new RegExp(`^([A-Za-z]{3})(?:${HSPACE}+|(?=[0-9+-]))`);
const TRAILING_CURRENCY_SYMBOL = /^(?:(?:US|CA|AU|NZ|HK|S|R)?\p{Sc})$/u;
const TRAILING_TOKEN = new RegExp(`^${HSPACE}*(\\S+)$`);
const SHORT_UNIT = /^[A-Za-zµμ]{1,4}[²³]?$/;
const TEMPERATURE_UNIT = /^°[CFcf]$/;
const SPACE_GROUP = /[\u00a0\u202f\u2009]/g;

/** Finds the computer's grouping and decimal marks (from a 5-digit sample so min2 locales include both). */
export function getLocaleSeparators(locale?: string): { group: string; decimal: string } {
  let group = ",";
  let decimal = ".";
  for (const part of new Intl.NumberFormat(locale).formatToParts(12345.6)) {
    if (part.type === "group") group = part.value;
    else if (part.type === "decimal") decimal = part.value;
  }
  return { group, decimal };
}

function isAllowedTrailingDecoration(token: string): boolean {
  if (token === "%" || token === "‰" || token === "×") return true;
  if (TRAILING_CURRENCY_SYMBOL.test(token)) return true;
  if (/^[A-Za-z]{3}$/.test(token) && CURRENCY_CODES.has(token.toUpperCase())) return true;
  if (TEMPERATURE_UNIT.test(token)) return true;
  const lower = token.toLowerCase();
  if (LONG_UNIT_WORDS.has(lower)) return true;
  if (!SHORT_UNIT.test(token)) return false;
  if (REJECTED_SINGLE_LETTERS.has(token)) return false;
  if (NON_UNIT_WORDS.has(lower)) return false;
  return true;
}

function isGroupedThousands(part: string, sep: string): boolean {
  const groups = part.split(sep);
  if (groups.length < 2) return false;
  const [first, ...rest] = groups;
  if (!first || !/^[1-9]\d{0,2}$/.test(first)) return false;
  return rest.every((group) => /^\d{3}$/.test(group));
}

function splitNumericBody(
  rawBody: string,
  locale?: string,
): { intPart: string; fracPart: string } | null {
  const body = rawBody.replace(SPACE_GROUP, " ").replaceAll("\u2019", "'");
  if (!body || !/^[0-9., ']+$/.test(body)) return null;
  if (!/\d$/.test(body)) return null;
  if (/[., ']{2}/.test(body)) return null;

  const hasSpace = body.includes(" ");
  const hasApostrophe = body.includes("'");
  const hasDot = body.includes(".");
  const hasComma = body.includes(",");

  if (!hasSpace && !hasApostrophe && !hasDot && !hasComma) {
    return { intPart: body, fracPart: "" };
  }

  // Space or apostrophe is always a thousands separator, never a decimal mark.
  if (hasSpace || hasApostrophe) {
    if (hasSpace && hasApostrophe) return null;
    if (hasDot && hasComma) return null;
    const groupSep = hasSpace ? " " : "'";
    const decimalSep = hasDot ? "." : hasComma ? "," : null;
    if (!decimalSep) {
      return isGroupedThousands(body, groupSep)
        ? { intPart: body.replaceAll(groupSep, ""), fracPart: "" }
        : null;
    }
    const parts = body.split(decimalSep);
    if (parts.length !== 2) return null;
    const [intText, fracPart] = parts;
    if (!intText || !fracPart || !/^\d+$/.test(fracPart)) return null;
    if (!isGroupedThousands(intText, groupSep)) return null;
    return { intPart: intText.replaceAll(groupSep, ""), fracPart };
  }

  // Both dot and comma: the last one is decimal, the earlier one must be valid 3-digit grouping.
  if (hasDot && hasComma) {
    const lastDot = body.lastIndexOf(".");
    const lastComma = body.lastIndexOf(",");
    const decimalSep = lastDot > lastComma ? "." : ",";
    const groupSep = decimalSep === "." ? "," : ".";
    const parts = body.split(decimalSep);
    if (parts.length !== 2) return null;
    const [intText, fracPart] = parts;
    if (!intText || !fracPart || !/^\d+$/.test(fracPart)) return null;
    if (!isGroupedThousands(intText, groupSep)) return null;
    return { intPart: intText.replaceAll(groupSep, ""), fracPart };
  }

  // Only dot or only comma.
  const sep = hasDot ? "." : ",";
  const parts = body.split(sep);
  if (parts.length > 2) {
    // Multiple occurrences of the same mark can only be thousands separators.
    return isGroupedThousands(body, sep)
      ? { intPart: body.replaceAll(sep, ""), fracPart: "" }
      : null;
  }

  const [left = "", right = ""] = parts;
  // Leading separator (".5", ",5"), non-3 trailing digits ("12,5", "12.50"), leading zero
  // ("0.250"), or 4+ leading digits ("1234.567") are always decimals.
  if (left === "") return { intPart: "0", fracPart: right };
  if (right.length !== 3 || left.startsWith("0") || left.length > 3) {
    return { intPart: left, fracPart: right };
  }

  // The sole ambiguous shape ("1,250" vs "1.250"): follow the computer's locale.
  const { group } = getLocaleSeparators(locale);
  if (sep === group) {
    return { intPart: left + right, fracPart: "" };
  }
  return { intPart: left, fracPart: right };
}

/**
 * Parses a number typed into a custom Number field. Empty text clears the field (`null`).
 * Allows at most one currency symbol/code, `%`, or short trailing unit, and refuses prose,
 * fractions, malformed grouping, or numbers with more than 15 significant digits.
 */
export function parseNumber(raw: string, options?: { locale?: string }): ParseNumberResult {
  const trimmed = raw.trim().replaceAll("\u2212", "-");
  if (trimmed === "") return { ok: true, value: null };
  if (/[\r\n]/.test(trimmed)) return { ok: false, reason: "not_a_number" };

  let rest = trimmed;
  let sign: "" | "-" | "+" = "";
  let hasLeadingUnit = false;

  if (rest.startsWith("-") || rest.startsWith("+")) {
    sign = rest[0] as "-" | "+";
    rest = rest.slice(1).trimStart();
    if (rest.startsWith("-") || rest.startsWith("+")) {
      return { ok: false, reason: "not_a_number" };
    }
  }

  const symbolMatch = LEADING_CURRENCY_SYMBOL.exec(rest);
  if (symbolMatch) {
    hasLeadingUnit = true;
    rest = rest.slice(symbolMatch[0].length);
  } else {
    const codeMatch = LEADING_CURRENCY_CODE.exec(rest);
    if (codeMatch?.[1] && CURRENCY_CODES.has(codeMatch[1].toUpperCase())) {
      hasLeadingUnit = true;
      rest = rest.slice(codeMatch[0].length);
    }
  }

  if (hasLeadingUnit && sign === "" && (rest.startsWith("-") || rest.startsWith("+"))) {
    sign = rest[0] as "-" | "+";
    rest = rest.slice(1).trimStart();
    if (rest.startsWith("-") || rest.startsWith("+")) {
      return { ok: false, reason: "not_a_number" };
    }
  }

  let lastDigit = -1;
  for (let i = rest.length - 1; i >= 0; i -= 1) {
    const code = rest.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      lastDigit = i;
      break;
    }
  }
  if (lastDigit === -1) return { ok: false, reason: "not_a_number" };

  let body = rest;
  if (lastDigit < rest.length - 1) {
    if (hasLeadingUnit) return { ok: false, reason: "not_a_number" };
    const trailing = rest.slice(lastDigit + 1);
    const tokenMatch = TRAILING_TOKEN.exec(trailing);
    if (!tokenMatch?.[1] || !isAllowedTrailingDecoration(tokenMatch[1])) {
      return { ok: false, reason: "not_a_number" };
    }
    body = rest.slice(0, lastDigit + 1);
  }

  const split = splitNumericBody(body, options?.locale);
  if (!split) return { ok: false, reason: "not_a_number" };

  const trimmedInt = split.intPart.replace(/^0+/, "");
  const trimmedFrac = split.fracPart.replace(/0+$/, "");

  if (trimmedInt === "" && trimmedFrac === "") {
    return { ok: true, value: 0 };
  }

  const significantDigits =
    trimmedInt !== ""
      ? trimmedInt.length + trimmedFrac.length
      : trimmedFrac.replace(/^0+/, "").length;

  if (significantDigits > MAX_SIGNIFICANT_DIGITS || trimmedFrac.length > MAX_SIGNIFICANT_DIGITS) {
    return { ok: false, reason: "too_many_digits" };
  }

  const canonical = `${sign === "-" ? "-" : ""}${trimmedInt || "0"}${
    trimmedFrac ? `.${trimmedFrac}` : ""
  }`;
  const value = Number(canonical);
  if (!Number.isFinite(value)) return { ok: false, reason: "not_a_number" };
  return { ok: true, value: Object.is(value, -0) ? 0 : value };
}

/**
 * Formats a number for display, adding locale grouping separators only from five integer digits on
 * so four-digit values like years ("2026") or "1250.5" never read with a comma.
 */
export function formatNumberDisplay(value: number, options?: { locale?: string }): string {
  if (!Number.isFinite(value)) return "";
  const normalized = Object.is(value, -0) ? 0 : value;
  if (normalized !== 0 && Math.abs(normalized) < 1e-15) {
    return String(normalized);
  }
  return new Intl.NumberFormat(options?.locale, {
    useGrouping: Math.abs(normalized) >= GROUPING_THRESHOLD,
    maximumFractionDigits: MAX_SIGNIFICANT_DIGITS,
  }).format(normalized);
}

/** Plain-language error shown below a custom Number field when input is refused. */
export function formatNumberError(
  raw: string,
  reason: NumberParseErrorReason,
  savedDisplay: string,
  compact?: boolean,
): string {
  if (compact) {
    const base = reason === "too_many_digits" ? "Too many digits" : "Not a number";
    return savedDisplay ? `${base} (still ${savedDisplay})` : base;
  }
  const trimmed = raw.trim();
  const quoted = trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed;
  const base =
    reason === "too_many_digits"
      ? `“${quoted}” has too many digits.`
      : `“${quoted}” isn't a number.`;
  return savedDisplay ? `${base} It's still ${savedDisplay}.` : base;
}

/** Parses a whole number within `[min, max]` for settings and dialog fields (minutes, ports, etc.). */
export function parseWholeNumber(
  raw: string,
  range: { min: number; max: number },
): ParseWholeNumberResult {
  const trimmed = raw.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  if (!/^\d+$/.test(trimmed)) return { ok: false, reason: "not_a_whole_number" };
  if (trimmed.replace(/^0+/, "").length > MAX_SIGNIFICANT_DIGITS) {
    return { ok: false, reason: "out_of_range" };
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < range.min || value > range.max) {
    return { ok: false, reason: "out_of_range" };
  }
  return { ok: true, value };
}

/** Plain-language error for whole-number inputs such as focus minutes, intervals, limits, and ports. */
export function describeWholeNumberError(range: { min: number; max: number }): string {
  return `Enter a whole number from ${range.min} to ${range.max}.`;
}
