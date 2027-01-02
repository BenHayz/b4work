import {
  MAX_ESTIMATED_MINUTES,
  shiftDateKey,
  WORK_DAY_MINUTES,
  WORK_WEEK_MINUTES,
} from "./date.ts";
import type {
  DaySlot,
  ItemPriority,
  RepeatBreak,
  RepeatFrequency,
  RepeatMonthWeek,
  RepeatRule,
  RepeatWeekday,
  SpaceWithMeta,
  WaitingOn,
} from "./index.ts";
import {
  type ItemLinkKind,
  inferItemLinkKind,
  MAX_ITEM_LINK_TITLE_LEN,
  MAX_ITEM_LINKS,
  normalizeItemLinkKey,
  shortAddress,
  stripTrackingParams,
  trimTrailingUrlPunctuation,
  validateItemLinkUrl,
} from "./itemLinks.ts";
import {
  firstOccurrenceOnOrAfter,
  MAX_REPEAT_BREAKS,
  MAX_REPEAT_COUNT,
  REPEAT_WEEKDAYS,
} from "./recurrence.ts";
import { normalizeStartTime } from "./schedule.ts";
import { foldText } from "./searchWords.ts";

export interface QuickParseSpaceLike {
  id: string;
  slug: string;
  name: string;
}

export interface QuickParseLabelLike {
  id: string;
  name: string;
  spaceId: string | null;
}

export interface QuickParseWarning {
  token: string;
  reason: string;
}

export interface QuickCaptureSyntaxEntry {
  readonly id:
    | "space_or_label"
    | "scheduled"
    | "start_time"
    | "due"
    | "repeat"
    | "estimate"
    | "priority"
    | "day_slot"
    | "waiting_for"
    | "waiting_on"
    | "link"
    | "literal";
  /** Concise example shown in `b4work help add`. */
  readonly cliExample: string;
  /** Concise description shown in `b4work help add`. */
  readonly cliMeaning: string;
  /** Short examples shown in the in-app quick-add helper. */
  readonly shortExamples: readonly string[];
  /** Full set of token forms documented in the Help guide. */
  readonly examples: readonly string[];
  /** Plain-language explanation shared by the app and guide. */
  readonly meaning: string;
  /** Extra notes (ranges, aliases, edge cases) for the full guide table. */
  readonly details: string;
}

/**
 * Single source of truth for everything `parseQuickCapture` understands.
 * Shared by `b4work help add`, the in-app quick-add helper, and `docs/guide/typing-details.md`.
 */
export const QUICK_CAPTURE_SYNTAX: readonly QuickCaptureSyntaxEntry[] = [
  {
    id: "space_or_label",
    cliExample: "#home",
    cliMeaning: "the Space, or a label",
    shortExamples: ["#home"],
    examples: ["#home", "#design"],
    meaning: "The Space it belongs to, or a label",
    details:
      "Matches a Space by name or slug, or any label in that Space or in all Spaces. You can add more than one label.",
  },
  {
    id: "scheduled",
    cliExample: "tomorrow, +3d",
    cliMeaning: "the day to do it",
    shortExamples: ["tomorrow", "next fri", "+3d"],
    examples: ["today", "@today", "tomorrow", "tmrw", "@tomorrow", "next mon..sun", "+3d", "+2w"],
    meaning: "The day you plan to do it",
    details:
      "`+1d` to `+365d` for days ahead, `+1w` to `+52w` for weeks ahead, or `next` followed by a weekday (such as `next fri`).",
  },
  {
    id: "start_time",
    cliExample: "14:30, at 3pm",
    cliMeaning: "the clock time",
    shortExamples: ["14:30", "at 3pm"],
    examples: ["14:30", "9:00", "3pm", "3 pm", "2:30pm", "at 9", "at 3pm"],
    meaning: "The clock time for the item",
    details:
      "Put at the end of the line or next to a day (such as `Dentist tomorrow 14:30`). Alone, it schedules for today (or the open day). The time of day follows from it.",
  },
  {
    id: "due",
    cliExample: "due:fri",
    cliMeaning: "the deadline",
    shortExamples: ["due:fri", "due:+2w"],
    examples: ["due:today", "due:tomorrow", "due:fri", "due:+3d", "due:+2w", "due:2026-12-30"],
    meaning: "The day it has to be done by",
    details:
      "Accepts `today`, `tomorrow` (`tmrw`), a weekday, `+1d` to `+365d`, `+1w` to `+52w`, or `YYYY-MM-DD`.",
  },
  {
    id: "repeat",
    cliExample: "every mon and thu",
    cliMeaning:
      "that it comes back (every day/week/month/year, every other week, every first tue, every last day, daily/weekly/monthly/yearly, until jan 10, for 10 times, not from mar 8 to 14)",
    shortExamples: [
      "every mon and thu",
      "every first tue",
      "every last day",
      "every other week",
      "every year",
      "weekly",
      "until jan 10",
    ],
    examples: [
      "every day",
      "every weekday",
      "every week",
      "every month",
      "every year",
      "every other week",
      "every mon, thu",
      "every monday and thursday",
      "every tue",
      "every first tue",
      "every last day",
      "daily",
      "weekly",
      "monthly",
      "yearly",
      "until jan 10",
      "for 10 times",
      "not from mar 8 to 14",
    ],
    meaning: "How often it repeats",
    details:
      "Supports `every <N>` (1–365), `every other …`, weekdays (`every mon, thu`, `every 2 weeks on mon and thu`), monthly rules (`every first tue`, `every last fri`, `every last day`), `daily`/`weekly`/`monthly`/`yearly` at the end, ends (`until jan 10`, `for 10 times`), and breaks (`not from mar 8 to 14`).",
  },
  {
    id: "estimate",
    cliExample: "~30m",
    cliMeaning: "how long it takes",
    shortExamples: ["~30m", "~2h", "~2d"],
    examples: ["~30m", "~1h", "~1.5h", "~2h30m", "~2 days", "~1w", "est:45m"],
    meaning: "How long it takes",
    details:
      "From 1 minute up to 400 hours (`~10h`, `~2d`, `~2 days`, `~1w`; 1 day = 8h, 1 week = 40h).",
  },
  {
    id: "priority",
    cliExample: "p1 to p4",
    cliMeaning: "the priority",
    shortExamples: ["!urgent", "!high", "!low"],
    examples: ["p1 / !urgent", "p2 / !high", "p3 / !med / !medium", "p4 / !low"],
    meaning: "How important it is",
    details: "From `p1` / `!urgent` (highest) down to `p4` / `!low`.",
  },
  {
    id: "day_slot",
    cliExample: "@morning",
    cliMeaning: "the part of the day",
    shortExamples: ["@morning", "@evening"],
    examples: ["@morning", "@afternoon", "@evening"],
    meaning: "The part of the day on Today",
    details:
      "Places the item in Morning, Afternoon, or Evening when viewing Today by *Time of day*.",
  },
  {
    id: "waiting_for",
    cliExample: "waiting for Kim",
    cliMeaning: "who you are waiting on",
    shortExamples: ["waiting for Kim"],
    examples: ["waiting for Kim", "waiting for Kim: sends the numbers"],
    meaning: "Who you are waiting on",
    details:
      "Put at the end of the line. Use `Name: detail` to group by person under *Views → Waiting on someone else*.",
  },
  {
    id: "waiting_on",
    cliExample: "@me, @other",
    cliMeaning: "who has to do something first",
    shortExamples: ["@me", "@other"],
    examples: ["@me", "@other", "@agent"],
    meaning: "Who has to do the next step",
    details:
      "`@me` puts it in *Needs me*, `@other` marks it waiting on someone else, and `@agent` marks it waiting on an agent (when Agents is on).",
  },
  {
    id: "link",
    cliExample: "https://…",
    cliMeaning: "attach a web link",
    shortExamples: ["https://…", "[Name](https://…)"],
    examples: ["https://example.com/plan", "[Teak guide](https://example.com/teak)"],
    meaning: "Attach a clickable web link",
    details:
      "Leaves the title and becomes a link on the item (removing `utm_*`, `fbclid`, and `gclid`). Wrap in double quotes to keep it in the title.",
  },
  {
    id: "literal",
    cliExample: '"tomorrow"',
    cliMeaning: "keep a word as part of the title",
    shortExamples: ['"tomorrow"', '"P1"'],
    examples: ['"tomorrow"', '"P1"', '"waiting for Godot"'],
    meaning: "Keep a word as part of the title",
    details:
      "Wrap words or phrases in double quotes so they stay in the title instead of being read as details.",
  },
];

/** Formats `QUICK_CAPTURE_SYNTAX` for `b4work help add`. */
export function formatQuickCaptureCliHelp(): string {
  const width = Math.max(...QUICK_CAPTURE_SYNTAX.map((entry) => entry.cliExample.length)) + 2;
  const rows = QUICK_CAPTURE_SYNTAX.map(
    (entry) => `  ${entry.cliExample.padEnd(width)}${entry.cliMeaning}`,
  );
  return `The text can also say:\n${rows.join("\n")}`;
}

/** Formats `QUICK_CAPTURE_SYNTAX` as a Markdown table for `docs/guide/typing-details.md`. */
export function formatQuickCaptureMarkdownTable(): string {
  const header = "| What you type | What it sets | Details |";
  const divider = "| --- | --- | --- |";
  const rows = QUICK_CAPTURE_SYNTAX.map((entry) => {
    const tokens = entry.examples.map((example) => `\`${example}\``).join(", ");
    return `| ${tokens} | ${entry.meaning} | ${entry.details} |`;
  });
  return [header, divider, ...rows].join("\n");
}

export interface ParsedQuickLink {
  url: string;
  title: string;
  kind: ItemLinkKind;
}

export interface ParsedQuickCapture {
  title: string;
  scheduledFor?: string;
  startTime?: string;
  dueAt?: string;
  dueDateKey?: string;
  estimatedMinutes?: number;
  daySlot?: DaySlot;
  repeatRule?: RepeatRule;
  priority?: ItemPriority;
  spaceId?: string;
  spaceName?: string;
  labelIds: string[];
  labelNames: string[];
  links: ParsedQuickLink[];
  waitingOn?: WaitingOn;
  waitingNote?: string;
  warnings: QuickParseWarning[];
  hasMetadata: boolean;
}

const WEEKDAY_MAP: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const REPEAT_WEEKDAY_MAP: Record<string, RepeatWeekday> = {
  mon: "mon",
  monday: "mon",
  tue: "tue",
  tues: "tue",
  tuesday: "tue",
  wed: "wed",
  wednesday: "wed",
  thu: "thu",
  thur: "thu",
  thurs: "thu",
  thursday: "thu",
  fri: "fri",
  friday: "fri",
  sat: "sat",
  saturday: "sat",
  sun: "sun",
  sunday: "sun",
};

const REPEAT_UNIT_MAP: Record<string, RepeatFrequency> = {
  day: "daily",
  days: "daily",
  weekday: "weekdays",
  weekdays: "weekdays",
  week: "weekly",
  weeks: "weekly",
  month: "monthly",
  months: "monthly",
  year: "yearly",
  years: "yearly",
};

const SINGLE_REPEAT_WORD_MAP: Record<string, RepeatFrequency> = {
  daily: "daily",
  weekly: "weekly",
  monthly: "monthly",
  yearly: "yearly",
};

const ORDINAL_WEEK_MAP: Record<string, RepeatMonthWeek> = {
  "1st": 1,
  first: 1,
  "2nd": 2,
  second: 2,
  "3rd": 3,
  third: 3,
  "4th": 4,
  fourth: 4,
  last: -1,
};

const MONTH_NAME_MAP: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

function isValidCalendarDateKey(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function buildValidDateKey(year: number, month1: number, day: number): string | null {
  if (year < 1000 || year > 9999 || month1 < 1 || month1 > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month1 - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month1 - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function nextWeekdayDateKey(todayKey: string, targetDow: number): string {
  const [y, m, d] = todayKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1));
  const currentDow = dt.getUTCDay();
  let delta = (targetDow - currentDow + 7) % 7;
  if (delta === 0) delta = 7;
  return shiftDateKey(todayKey, delta);
}

function resolveMonthDayOnOrAfter(
  month1: number,
  day: number,
  floorKey: string,
  explicitYear?: number,
): string | null {
  if (explicitYear !== undefined) {
    return buildValidDateKey(explicitYear, month1, day);
  }
  const floorYear = Number(floorKey.slice(0, 4)) || 2026;
  // Feb 29 without a year resolves to the next leap year on or after floorKey
  if (month1 === 2 && day === 29) {
    for (let y = floorYear; y <= floorYear + 8; y += 1) {
      const candidate = buildValidDateKey(y, 2, 29);
      if (candidate && candidate >= floorKey) return candidate;
    }
    return null;
  }
  const thisYear = buildValidDateKey(floorYear, month1, day);
  if (!thisYear) return null;
  if (thisYear >= floorKey) return thisYear;
  return buildValidDateKey(floorYear + 1, month1, day);
}

function parseDayNumberToken(raw: string): { day: number; hadTrailingComma: boolean } | null {
  const hadTrailingComma = raw.endsWith(",");
  const core = hadTrailingComma ? raw.slice(0, -1) : raw;
  const m = /^(\d{1,2})(?:st|nd|rd|th)?$/i.exec(core);
  if (!m) return null;
  const day = Number(m[1]);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  return { day, hadTrailingComma };
}

function parseYearToken(raw: string): number | null {
  if (!/^\d{4}$/.test(raw)) return null;
  const year = Number(raw);
  return year >= 1900 && year <= 2100 ? year : null;
}

interface ParsedNaturalDate {
  dateKey?: string;
  length: number;
  /** True when the date specified a month+day (so a following `to 14` can inherit its month/year). */
  month?: number;
  year?: number;
  invalidReason?: string;
}

/**
 * Parses a natural date expression starting at `tokens[start]` for `until <date>` and
 * `not from <d1> to <d2>`:
 * - ISO `YYYY-MM-DD`
 * - `today` / `tomorrow` / `tmrw` / weekday (`fri`, `monday`)
 * - `<month> <day> [year]` (`jan 10`, `March 8`, `jan 10, 2027`, `jan 10th 2027`)
 * - `<day> <month> [year]` (`10 jan`, `8 March 2027`)
 * - `<month> [year]` (`june`, `june 2027` -> 1st of that month; `<current month> <year>` -> last day of that month, when `allowMonthOnly` is true)
 */
function parseNaturalDateAt(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean }>,
  start: number,
  floorKey: string,
  options: { allowMonthOnly?: boolean; allowBareDayInMonth?: { year: number; month: number } } = {},
): ParsedNaturalDate | null {
  const t0 = tokens[start];
  if (!t0 || t0.quoted) return null;
  const lower0 = t0.raw.toLowerCase();

  // ISO YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(lower0)) {
    if (isValidCalendarDateKey(lower0)) {
      const [y, m] = lower0.split("-").map(Number);
      return { dateKey: lower0, length: 1, year: y, month: m };
    }
    return { length: 1, invalidReason: `${t0.raw} isn't a valid calendar date` };
  }

  if (lower0 === "today") {
    const [y, m] = floorKey.split("-").map(Number);
    return { dateKey: floorKey, length: 1, year: y, month: m };
  }
  if (lower0 === "tomorrow" || lower0 === "tmrw") {
    const dk = shiftDateKey(floorKey, 1);
    const [y, m] = dk.split("-").map(Number);
    return { dateKey: dk, length: 1, year: y, month: m };
  }
  const dow = WEEKDAY_MAP[lower0];
  if (dow !== undefined) {
    const dk = nextWeekdayDateKey(floorKey, dow);
    const [y, m] = dk.split("-").map(Number);
    return { dateKey: dk, length: 1, year: y, month: m };
  }

  // `<month> <day> [year]` or `<month> [year]`
  const month0 = MONTH_NAME_MAP[lower0];
  if (month0 !== undefined) {
    const t1 = tokens[start + 1];
    if (t1 && !t1.quoted) {
      const dayParsed = parseDayNumberToken(t1.raw);
      if (dayParsed) {
        const t2 = tokens[start + 2];
        const explicitYear = t2 && !t2.quoted ? parseYearToken(t2.raw) : null;
        if (dayParsed.hadTrailingComma && explicitYear === null) {
          // e.g. `jan 10,` without a year -> still parse `jan 10`? Only if no stray comma on end unless year follows
          const dk = resolveMonthDayOnOrAfter(month0, dayParsed.day, floorKey);
          if (!dk) {
            return {
              length: 2,
              invalidReason: `"${t0.raw} ${t1.raw.slice(0, -1)}" isn't a valid calendar date`,
            };
          }
          return { dateKey: dk, length: 2, year: Number(dk.slice(0, 4)), month: month0 };
        }
        const length = explicitYear !== null ? 3 : 2;
        const dk = resolveMonthDayOnOrAfter(
          month0,
          dayParsed.day,
          floorKey,
          explicitYear ?? undefined,
        );
        if (!dk) {
          const phrase = tokens
            .slice(start, start + length)
            .map((t) => t.raw)
            .join(" ");
          return { length, invalidReason: `"${phrase}" isn't a valid calendar date` };
        }
        return { dateKey: dk, length, year: Number(dk.slice(0, 4)), month: month0 };
      }
      // Check for invalid day number after month (e.g. `feb 32` or `jan 0`)
      if (/^\d{1,2}(?:st|nd|rd|th)?$/i.test(t1.raw)) {
        return {
          length: 2,
          invalidReason: `"${t0.raw} ${t1.raw}" isn't a valid calendar date`,
        };
      }
    }
    if (options.allowMonthOnly) {
      const explicitYear = t1 && !t1.quoted ? parseYearToken(t1.raw) : null;
      const length = explicitYear !== null ? 2 : 1;
      const [floorYear = 2026, floorMonth = 1] = floorKey.split("-").map(Number);
      const day =
        explicitYear !== null && explicitYear === floorYear && month0 === floorMonth
          ? new Date(Date.UTC(explicitYear, month0, 0)).getUTCDate()
          : 1;
      const dk = resolveMonthDayOnOrAfter(month0, day, floorKey, explicitYear ?? undefined);
      if (dk) {
        return { dateKey: dk, length, year: Number(dk.slice(0, 4)), month: month0 };
      }
    }
    return null;
  }

  // `<day> <month> [year]`
  const day0 = parseDayNumberToken(t0.raw);
  if (day0 && !day0.hadTrailingComma) {
    const t1 = tokens[start + 1];
    if (t1 && !t1.quoted) {
      const month1 = MONTH_NAME_MAP[t1.raw.toLowerCase()];
      if (month1 !== undefined) {
        const t2 = tokens[start + 2];
        const explicitYear = t2 && !t2.quoted ? parseYearToken(t2.raw) : null;
        const length = explicitYear !== null ? 3 : 2;
        const dk = resolveMonthDayOnOrAfter(month1, day0.day, floorKey, explicitYear ?? undefined);
        if (!dk) {
          const phrase = tokens
            .slice(start, start + length)
            .map((t) => t.raw)
            .join(" ");
          return { length, invalidReason: `"${phrase}" isn't a valid calendar date` };
        }
        return { dateKey: dk, length, year: Number(dk.slice(0, 4)), month: month1 };
      }
    }
    if (options.allowBareDayInMonth) {
      const dk = buildValidDateKey(
        options.allowBareDayInMonth.year,
        options.allowBareDayInMonth.month,
        day0.day,
      );
      if (!dk) {
        return { length: 1, invalidReason: `"${t0.raw}" isn't a valid day of that month` };
      }
      return {
        dateKey: dk,
        length: 1,
        year: options.allowBareDayInMonth.year,
        month: options.allowBareDayInMonth.month,
      };
    }
  }

  if (options.allowBareDayInMonth && /^\d{1,2}(?:st|nd|rd|th)?$/i.test(t0.raw)) {
    return { length: 1, invalidReason: `"${t0.raw}" isn't a valid day of that month` };
  }

  return null;
}

function parseWeekdayListAt(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean }>,
  start: number,
): { weekdays: RepeatWeekday[]; length: number } | null {
  const seen = new Set<RepeatWeekday>();
  let idx = start;

  const parseSegment = (
    rawToken: string,
  ): { days: RepeatWeekday[]; trailingComma: boolean } | null => {
    const trailingComma = rawToken.endsWith(",");
    const body = trailingComma ? rawToken.slice(0, -1) : rawToken;
    if (!body) return null;
    const parts = body.split(",");
    const days: RepeatWeekday[] = [];
    for (const part of parts) {
      const mapped = REPEAT_WEEKDAY_MAP[part.toLowerCase()];
      if (!mapped) return null;
      days.push(mapped);
    }
    return { days, trailingComma };
  };

  const firstTok = tokens[idx];
  if (!firstTok || firstTok.quoted) return null;
  const firstSeg = parseSegment(firstTok.raw);
  if (!firstSeg) return null;
  // Don't match a lone trailing-comma weekday unless another weekday actually follows it
  if (firstSeg.trailingComma) {
    const peekNext = tokens[idx + 1];
    if (!peekNext || peekNext.quoted) return null;
    const isAndThenDay =
      (peekNext.raw.toLowerCase() === "and" || peekNext.raw === "&") &&
      tokens[idx + 2] &&
      !tokens[idx + 2]?.quoted &&
      parseSegment(tokens[idx + 2]?.raw ?? "") !== null;
    const isDirectDay = parseSegment(peekNext.raw) !== null;
    if (!isAndThenDay && !isDirectDay) return null;
  }

  for (const d of firstSeg.days) seen.add(d);
  let lastHadComma = firstSeg.trailingComma;
  idx += 1;

  while (idx < tokens.length) {
    const cur = tokens[idx];
    if (!cur || cur.quoted) break;
    const lower = cur.raw.toLowerCase();

    if (lower === "and" || lower === "&" || cur.raw === ",") {
      const next = tokens[idx + 1];
      if (!next || next.quoted) break;
      const seg = parseSegment(next.raw);
      if (!seg) break;
      if (seg.trailingComma) {
        // Only consume trailing comma if another weekday follows
        const after = tokens[idx + 2];
        const hasMore =
          after &&
          !after.quoted &&
          (parseSegment(after.raw) !== null ||
            ((after.raw.toLowerCase() === "and" || after.raw === "&") &&
              tokens[idx + 3] &&
              !tokens[idx + 3]?.quoted &&
              parseSegment(tokens[idx + 3]?.raw ?? "") !== null));
        if (!hasMore) break;
      }
      for (const d of seg.days) seen.add(d);
      lastHadComma = seg.trailingComma;
      idx += 2;
      continue;
    }

    if (lastHadComma) {
      const seg = parseSegment(cur.raw);
      if (!seg) break;
      for (const d of seg.days) seen.add(d);
      lastHadComma = seg.trailingComma;
      idx += 1;
      continue;
    }

    break;
  }

  const ordered = REPEAT_WEEKDAYS.filter((day) => seen.has(day));
  if (ordered.length === 0) return null;
  return { weekdays: ordered, length: idx - start };
}

function matchOfTheMonthSuffix(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean }>,
  start: number,
): number {
  const t0 = tokens[start];
  const t1 = tokens[start + 1];
  const t2 = tokens[start + 2];
  if (
    t0 &&
    t1 &&
    t2 &&
    !t0.quoted &&
    !t1.quoted &&
    !t2.quoted &&
    t0.raw.toLowerCase() === "of" &&
    t1.raw.toLowerCase() === "the" &&
    t2.raw.toLowerCase() === "month"
  ) {
    return 3;
  }
  return 0;
}

interface MatchedEveryPhrase {
  length: number;
  rule?: RepeatRule;
  warning?: QuickParseWarning;
}

/**
 * Matches all `every ...` repeat phrases starting at `tokens[i]`:
 * - `every <N> days|weekdays|weeks|months|years [on <weekdays>]`
 * - `every other day|weekday|week|month|year|<weekdays> [on <weekdays>]`
 * - `every day|weekday|week|month|year [on <weekdays>]`
 * - `every <1st..4th|first..fourth|last> <weekday> [of the month]`
 * - `every last day [of the month]`
 * - `every <weekday list>` (`every tue`, `every mon, thu`, `every monday and thursday`)
 */
function matchEveryPhraseAt(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean }>,
  i: number,
): MatchedEveryPhrase | null {
  const tok = tokens[i];
  if (!tok || tok.quoted || tok.raw.toLowerCase() !== "every") return null;

  const t1 = tokens[i + 1];
  if (!t1 || t1.quoted) return null;
  const lower1 = t1.raw.toLowerCase();

  // 1. `every <N> <unit> [on <weekdays>]`
  if (/^\d+$/.test(t1.raw)) {
    const t2 = tokens[i + 2];
    if (t2 && !t2.quoted) {
      const frequency = REPEAT_UNIT_MAP[t2.raw.toLowerCase()];
      if (frequency) {
        const interval = Number(t1.raw);
        if (
          !t1.raw.startsWith("0") &&
          Number.isInteger(interval) &&
          interval >= 1 &&
          interval <= 365
        ) {
          let length = 3;
          let weekdays: RepeatWeekday[] | undefined;
          if (frequency === "weekly") {
            const t3 = tokens[i + 3];
            if (t3 && !t3.quoted && t3.raw.toLowerCase() === "on") {
              const list = parseWeekdayListAt(tokens, i + 4);
              if (list) {
                weekdays = list.weekdays;
                length += 1 + list.length;
              }
            }
          }
          return {
            length,
            rule: { frequency, interval, from: "scheduled", ...(weekdays ? { weekdays } : {}) },
          };
        }
        const phrase = `${tok.raw} ${t1.raw} ${t2.raw}`;
        return {
          length: 3,
          warning: { token: phrase, reason: `"${phrase}" is out of range (1–365)` },
        };
      }
    }
    return null;
  }

  // 2. `every other <unit|weekdays> [on <weekdays>]`
  if (lower1 === "other") {
    const t2 = tokens[i + 2];
    if (!t2 || t2.quoted) return null;
    const unit = REPEAT_UNIT_MAP[t2.raw.toLowerCase()];
    if (unit && /^(?:day|weekday|week|month|year)$/i.test(t2.raw)) {
      let length = 3;
      let weekdays: RepeatWeekday[] | undefined;
      if (unit === "weekly") {
        const t3 = tokens[i + 3];
        if (t3 && !t3.quoted && t3.raw.toLowerCase() === "on") {
          const list = parseWeekdayListAt(tokens, i + 4);
          if (list) {
            weekdays = list.weekdays;
            length += 1 + list.length;
          }
        }
      }
      return {
        length,
        rule: {
          frequency: unit,
          interval: 2,
          from: "scheduled",
          ...(weekdays ? { weekdays } : {}),
        },
      };
    }
    const list = parseWeekdayListAt(tokens, i + 2);
    if (list) {
      return {
        length: 2 + list.length,
        rule: { frequency: "weekly", interval: 2, from: "scheduled", weekdays: list.weekdays },
      };
    }
    return null;
  }

  // 3. `every last day [of the month]` or `every <ordinal> <weekday> [of the month]`
  const ordinalWeek = ORDINAL_WEEK_MAP[lower1];
  if (ordinalWeek !== undefined) {
    const t2 = tokens[i + 2];
    if (t2 && !t2.quoted) {
      const lower2 = t2.raw.toLowerCase();
      if (ordinalWeek === -1 && lower2 === "day") {
        const suffixLen = matchOfTheMonthSuffix(tokens, i + 3);
        return {
          length: 3 + suffixLen,
          rule: { frequency: "monthly", interval: 1, from: "scheduled", monthLastDay: true },
        };
      }
      const weekday = REPEAT_WEEKDAY_MAP[lower2];
      if (weekday) {
        const suffixLen = matchOfTheMonthSuffix(tokens, i + 3);
        return {
          length: 3 + suffixLen,
          rule: {
            frequency: "monthly",
            interval: 1,
            from: "scheduled",
            monthWeekday: { week: ordinalWeek, weekday },
          },
        };
      }
    }
    return null;
  }

  // 4. `every day|weekday|week|month|year [on <weekdays>]`
  if (/^(?:day|weekday|week|month|year)$/i.test(t1.raw)) {
    const frequency = REPEAT_UNIT_MAP[lower1];
    if (frequency) {
      let length = 2;
      let weekdays: RepeatWeekday[] | undefined;
      if (frequency === "weekly") {
        const t2 = tokens[i + 2];
        if (t2 && !t2.quoted && t2.raw.toLowerCase() === "on") {
          const list = parseWeekdayListAt(tokens, i + 3);
          if (list) {
            weekdays = list.weekdays;
            length += 1 + list.length;
          }
        }
      }
      return {
        length,
        rule: { frequency, interval: 1, from: "scheduled", ...(weekdays ? { weekdays } : {}) },
      };
    }
  }

  // 5. `every <weekday list>` (`every tue`, `every mon, thu`, `every monday and thursday`)
  const weekdayList = parseWeekdayListAt(tokens, i + 1);
  if (weekdayList) {
    return {
      length: 1 + weekdayList.length,
      rule: {
        frequency: "weekly",
        interval: 1,
        from: "scheduled",
        weekdays: weekdayList.weekdays,
      },
    };
  }

  return null;
}

type RepeatModifierMatch =
  | { kind: "until"; length: number; until?: string; token?: string; warning?: QuickParseWarning }
  | { kind: "count"; length: number; count?: number; token?: string; warning?: QuickParseWarning }
  | {
      kind: "break";
      length: number;
      brk?: RepeatBreak;
      token?: string;
      warning?: QuickParseWarning;
    };

function matchRepeatModifierAt(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean }>,
  i: number,
  todayKey: string,
): RepeatModifierMatch | null {
  const t0 = tokens[i];
  if (!t0 || t0.quoted) return null;
  const lower0 = t0.raw.toLowerCase();

  // `until <date>`
  if (lower0 === "until") {
    const parsed = parseNaturalDateAt(tokens, i + 1, todayKey, { allowMonthOnly: true });
    if (!parsed) return null;
    const phrase = tokens
      .slice(i, i + 1 + parsed.length)
      .map((t) => t.raw)
      .join(" ");
    if (parsed.invalidReason) {
      return {
        kind: "until",
        length: 1 + parsed.length,
        token: phrase,
        warning: { token: phrase, reason: parsed.invalidReason },
      };
    }
    return { kind: "until", length: 1 + parsed.length, until: parsed.dateKey, token: phrase };
  }

  // `for <N> times`
  if (lower0 === "for") {
    const t1 = tokens[i + 1];
    const t2 = tokens[i + 2];
    if (t1 && t2 && !t1.quoted && !t2.quoted && /^\d+$/.test(t1.raw) && /^times?$/i.test(t2.raw)) {
      const phrase = `${t0.raw} ${t1.raw} ${t2.raw}`;
      const n = Number(t1.raw);
      if (!t1.raw.startsWith("0") && Number.isInteger(n) && n >= 1 && n <= MAX_REPEAT_COUNT) {
        return { kind: "count", length: 3, count: n, token: phrase };
      }
      return {
        kind: "count",
        length: 3,
        token: phrase,
        warning: { token: phrase, reason: `"${phrase}" is out of range (1–${MAX_REPEAT_COUNT})` },
      };
    }
    return null;
  }

  // `not from <d1> to <d2>`
  if (lower0 === "not") {
    const t1 = tokens[i + 1];
    if (!t1 || t1.quoted || t1.raw.toLowerCase() !== "from") return null;
    const startDate = parseNaturalDateAt(tokens, i + 2, todayKey, { allowMonthOnly: false });
    if (!startDate) return null;
    const toIdx = i + 2 + startDate.length;
    const toTok = tokens[toIdx];
    if (
      !toTok ||
      toTok.quoted ||
      (toTok.raw.toLowerCase() !== "to" && toTok.raw !== "-" && toTok.raw !== "–")
    ) {
      return null;
    }
    const endStartIdx = toIdx + 1;
    const endFloor = startDate.dateKey ?? todayKey;
    const endDate = parseNaturalDateAt(tokens, endStartIdx, endFloor, {
      allowMonthOnly: false,
      allowBareDayInMonth:
        startDate.year && startDate.month
          ? { year: startDate.year, month: startDate.month }
          : undefined,
    });
    if (!endDate) return null;
    const totalLen = endStartIdx + endDate.length - i;
    const phrase = tokens
      .slice(i, i + totalLen)
      .map((t) => t.raw)
      .join(" ");
    if (startDate.invalidReason) {
      return {
        kind: "break",
        length: totalLen,
        warning: { token: phrase, reason: startDate.invalidReason },
      };
    }
    if (endDate.invalidReason) {
      return {
        kind: "break",
        length: totalLen,
        warning: { token: phrase, reason: endDate.invalidReason },
      };
    }
    if (!startDate.dateKey || !endDate.dateKey) return null;
    if (endDate.dateKey < startDate.dateKey) {
      return {
        kind: "break",
        length: totalLen,
        warning: {
          token: phrase,
          reason: `"${phrase}" ends before it starts`,
        },
      };
    }
    return {
      kind: "break",
      length: totalLen,
      brk: { from: startDate.dateKey, to: endDate.dateKey },
    };
  }

  return null;
}

const ESTIMATE_UNIT_WORD_RE =
  /^(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/;

function parseEstimateNumberUnit(amount: number, unit: string): number | undefined {
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  let mins: number;
  if (unit.startsWith("w")) mins = Math.round(amount * WORK_WEEK_MINUTES);
  else if (unit.startsWith("d")) mins = Math.round(amount * WORK_DAY_MINUTES);
  else if (unit.startsWith("h")) mins = Math.round(amount * 60);
  else mins = Math.round(amount);
  return Number.isInteger(mins) && mins >= 1 && mins <= MAX_ESTIMATED_MINUTES ? mins : undefined;
}

function parseEstimateToken(lower: string): number | undefined {
  // Strictly require `~` or `est:` prefix so prose like "Fix 2m timeout bug" or "1h outage" is never mangled
  const compound = /^(?:~|est:)(\d+)h(\d{1,2})m$/.exec(lower);
  if (compound) {
    const h = Number(compound[1]);
    const m = Number(compound[2]);
    if (m >= 1 && m <= 59) {
      const mins = h * 60 + m;
      if (Number.isInteger(mins) && mins >= 1 && mins <= MAX_ESTIMATED_MINUTES) return mins;
    }
    return undefined;
  }

  const single =
    /^(?:~|est:)(\d+(?:\.\d+)?)(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/.exec(
      lower,
    );
  if (single) {
    return parseEstimateNumberUnit(Number(single[1]), single[2] ?? "");
  }

  return undefined;
}

function parseDueToken(lower: string, todayKey: string): string | undefined {
  if (!lower.startsWith("due:") || lower.length <= 4) return undefined;
  const spec = lower.slice(4);
  if (spec === "today") return todayKey;
  if (spec === "tomorrow" || spec === "tmrw") return shiftDateKey(todayKey, 1);
  const dow = WEEKDAY_MAP[spec];
  if (dow !== undefined) return nextWeekdayDateKey(todayKey, dow);

  const plusDays = /^\+([1-9]\d{0,2})d$/.exec(spec);
  if (plusDays) {
    const n = Number(plusDays[1]);
    if (n >= 1 && n <= 365) return shiftDateKey(todayKey, n);
    return undefined;
  }

  const plusWeeks = /^\+([1-9]\d?)w$/.exec(spec);
  if (plusWeeks) {
    const n = Number(plusWeeks[1]);
    if (n >= 1 && n <= 52) return shiftDateKey(todayKey, n * 7);
    return undefined;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(spec) && isValidCalendarDateKey(spec)) {
    return spec;
  }

  return undefined;
}

function unwrapSpace(entry: SpaceWithMeta | QuickParseSpaceLike): QuickParseSpaceLike {
  return "space" in entry ? entry.space : entry;
}

function exactNameKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").normalize("NFC").toLowerCase();
}

function slugifyLabelNeedle(raw: string): string {
  return foldText(raw.trim())
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

function matchQuickSpace(
  rawNeedle: string,
  spaces: readonly QuickParseSpaceLike[],
): QuickParseSpaceLike | undefined {
  const exactNeedle = exactNameKey(rawNeedle);
  if (!exactNeedle) return undefined;

  // 1. Exact case-insensitive slug or name match
  const exact = spaces.find(
    (s) => exactNameKey(s.slug) === exactNeedle || exactNameKey(s.name) === exactNeedle,
  );
  if (exact) return exact;

  // 2. Unique normalized slug match against Space name (handles renamed multi-word or accented Spaces)
  const needleSlug = slugifyLabelNeedle(rawNeedle);
  if (!needleSlug) return undefined;

  const slugMatches = spaces.filter((s) => slugifyLabelNeedle(s.name) === needleSlug);
  if (slugMatches.length === 1) return slugMatches[0];

  return undefined;
}

function matchQuickLabel(
  rawNeedle: string,
  eligible: readonly QuickParseLabelLike[],
  preferredSpaceId: string | null,
): QuickParseLabelLike | undefined {
  const exactNeedle = exactNameKey(rawNeedle);
  if (!exactNeedle) return undefined;

  // 1. Exact case-insensitive name match across all eligible labels (Space beats global)
  if (preferredSpaceId !== null) {
    const spaceExact = eligible.find(
      (l) => l.spaceId === preferredSpaceId && exactNameKey(l.name) === exactNeedle,
    );
    if (spaceExact) return spaceExact;
  }
  const globalExact = eligible.find(
    (l) => l.spaceId === null && exactNameKey(l.name) === exactNeedle,
  );
  if (globalExact) return globalExact;

  // 2. Normalized Unicode, accent-insensitive look-alike match (never on empty slug, never ambiguous)
  const needleSlug = slugifyLabelNeedle(rawNeedle);
  if (!needleSlug) return undefined;

  const slugMatches = eligible.filter((l) => slugifyLabelNeedle(l.name) === needleSlug);
  if (slugMatches.length === 1) return slugMatches[0];

  // A Space label shadowing a global label of the exact same name is unambiguous
  if (preferredSpaceId !== null && slugMatches.length === 2) {
    const spaceMatch = slugMatches.find((l) => l.spaceId === preferredSpaceId);
    const globalMatch = slugMatches.find((l) => l.spaceId === null);
    if (
      spaceMatch &&
      globalMatch &&
      exactNameKey(spaceMatch.name) === exactNameKey(globalMatch.name)
    ) {
      return spaceMatch;
    }
  }

  return undefined;
}

interface RawToken {
  origIdx: number;
  raw: string;
  text: string;
  quoted: boolean;
  prefix?: string;
  inner?: string;
  suffix?: string;
  /** Parsed `[Label](https://…)` span. */
  markdownLink?: { label: string; url: string; suffix: string };
  /** Preserved text from a Markdown link label so metadata passes never strip words inside it. */
  isLinkLabel?: boolean;
  /** True when quotes actually prevented a recognized keyword, phrase, link, or warning from parsing. */
  protectsKeyword?: boolean;
}

type ConsumedKind = "schedule" | "meta" | null;

const ATTACHED_AMPM_RE = /^(\d{1,2})(?::(\d{2}))?(am|pm)$/i;
const SPACED_HOUR_RE = /^(\d{1,2})(?::(\d{2}))?$/;
const AMPM_ONLY_RE = /^(am|pm)$/i;
const BARE_AT_HOUR_RE = /^(\d{1,2})$/;

function to24HourClock(hour12: number, minute: number, meridiem: string): string | null {
  if (hour12 < 1 || hour12 > 12 || minute < 0 || minute > 59) return null;
  const lower = meridiem.toLowerCase();
  const hour24 = lower === "am" ? (hour12 === 12 ? 0 : hour12) : hour12 === 12 ? 12 : hour12 + 12;
  return `${String(hour24).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseStandaloneClockTimeToken(raw: string): string | null {
  const colon24 = normalizeStartTime(raw);
  if (colon24) return colon24;
  const ampm = ATTACHED_AMPM_RE.exec(raw);
  if (ampm) {
    return to24HourClock(Number(ampm[1]), ampm[2] ? Number(ampm[2]) : 0, ampm[3] as string);
  }
  return null;
}

function parseSpacedAmPmTokens(t0: string, t1: string): string | null {
  if (!AMPM_ONLY_RE.test(t1)) return null;
  const hMatch = SPACED_HOUR_RE.exec(t0);
  if (!hMatch) return null;
  return to24HourClock(Number(hMatch[1]), hMatch[2] ? Number(hMatch[2]) : 0, t1);
}

function parseBareAtHourToken(raw: string): string | null {
  const m = BARE_AT_HOUR_RE.exec(raw);
  if (!m) return null;
  const hour = Number(m[1]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
  return `${String(hour).padStart(2, "0")}:00`;
}

function matchClockTimeSpanAt(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean; isLinkLabel?: boolean; origIdx?: number }>,
  i: number,
  requireContiguous = false,
): { length: number; startTime: string } | null {
  const t0 = tokens[i];
  if (!t0 || t0.quoted || t0.isLinkLabel) return null;
  const contiguous = (count: number): boolean => {
    if (!requireContiguous) return true;
    const base = t0.origIdx;
    if (base === undefined) return true;
    for (let k = 1; k < count; k += 1) {
      if (tokens[i + k]?.origIdx !== base + k) return false;
    }
    return true;
  };

  if (t0.raw.toLowerCase() === "at") {
    const t1 = tokens[i + 1];
    const t2 = tokens[i + 2];
    if (
      t1 &&
      t2 &&
      !t1.quoted &&
      !t1.isLinkLabel &&
      !t2.quoted &&
      !t2.isLinkLabel &&
      contiguous(3)
    ) {
      const spaced = parseSpacedAmPmTokens(t1.raw, t2.raw);
      if (spaced) return { length: 3, startTime: spaced };
    }
    if (t1 && !t1.quoted && !t1.isLinkLabel && contiguous(2)) {
      const attached = parseStandaloneClockTimeToken(t1.raw) ?? parseBareAtHourToken(t1.raw);
      if (attached) return { length: 2, startTime: attached };
    }
    return null;
  }

  const t1 = tokens[i + 1];
  if (t1 && !t1.quoted && !t1.isLinkLabel && contiguous(2)) {
    const spaced = parseSpacedAmPmTokens(t0.raw, t1.raw);
    if (spaced) return { length: 2, startTime: spaced };
  }
  const single = parseStandaloneClockTimeToken(t0.raw);
  if (single) return { length: 1, startTime: single };
  return null;
}

function isClockTimePositionEligible(
  origStart: number,
  origEnd: number,
  consumedKind: readonly ConsumedKind[],
): boolean {
  // Trailing position: at the end of the line, or followed only by other recognized metadata tokens
  let allFollowingConsumed = true;
  for (let k = origEnd + 1; k < consumedKind.length; k += 1) {
    if (consumedKind[k] === null) {
      allFollowingConsumed = false;
      break;
    }
  }
  if (allFollowingConsumed) return true;

  // Or directly adjacent to a day/repeat/time-of-day token (e.g. "tomorrow at 9" or "14:30 tomorrow")
  if (origStart > 0 && consumedKind[origStart - 1] === "schedule") return true;
  if (origEnd + 1 < consumedKind.length && consumedKind[origEnd + 1] === "schedule") return true;
  return false;
}

const QUOTE_BEFORE_RE = /[([{]/;
const QUOTE_AFTER_RE = /[\s.,!?;:)'’\]}\-/]/;

/**
 * Recognizes a standalone bare `http(s)://` URL token (optionally wrapped in `(...)` or `<...>`
 * and/or followed by prose punctuation such as `.`, `,`, `;`, `!`, `?`), returning its cleaned URL.
 */
function parseBareUrlToken(raw: string): { url: string } | null {
  let candidate = raw;
  if (candidate.startsWith("(")) {
    const inner = candidate.slice(1);
    if (/^https?:\/\//i.test(inner)) {
      const stripped = inner.replace(/[.,;:!?]+$/, "");
      if (stripped.endsWith(")")) {
        candidate = stripped.slice(0, -1);
      }
    }
  } else if (candidate.startsWith("<")) {
    const inner = candidate.slice(1);
    if (/^https?:\/\//i.test(inner)) {
      const stripped = inner.replace(/[.,;:!?]+$/, "");
      if (stripped.endsWith(">")) {
        candidate = stripped.slice(0, -1);
      }
    }
  }

  if (!/^https?:\/\//i.test(candidate)) return null;
  const trimmed = trimTrailingUrlPunctuation(candidate);
  const checked = validateItemLinkUrl(trimmed);
  if (!checked.ok) return null;
  return { url: stripTrackingParams(checked.url) };
}

function tryReadMarkdownLink(
  trimmed: string,
  start: number,
): { end: number; label: string; url: string; suffix: string } | null {
  if (trimmed[start] !== "[") return null;
  const n = trimmed.length;
  const closeBracket = trimmed.indexOf("]", start + 1);
  if (closeBracket <= start + 1 || trimmed[closeBracket + 1] !== "(") return null;
  const rawLabel = trimmed.slice(start + 1, closeBracket);
  const label = rawLabel.trim();
  if (!label || rawLabel.includes("\n") || rawLabel.includes("[")) return null;

  const urlStart = closeBracket + 2;
  let depth = 1;
  let j = urlStart;
  while (j < n && depth > 0 && !/\s/.test(trimmed[j] ?? "")) {
    if (trimmed[j] === "(") depth += 1;
    else if (trimmed[j] === ")") depth -= 1;
    if (depth > 0) j += 1;
  }
  if (depth !== 0 || j <= urlStart) return null;

  const rawUrl = trimmed.slice(urlStart, j);
  const checked = validateItemLinkUrl(rawUrl);
  if (!checked.ok) return null;

  let end = j + 1;
  while (end < n && !/\s/.test(trimmed[end] ?? "")) end += 1;
  const suffix = trimmed.slice(j + 1, end);
  // Only allow quiet prose punctuation directly glued after `)` (avoid eating arbitrary text)
  if (suffix && !/^[.,!?;:)'’\]}-]+$/.test(suffix)) return null;

  return { end, label, url: stripTrackingParams(checked.url), suffix };
}

function tokenizeQuickCapture(trimmed: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  const n = trimmed.length;

  while (i < n) {
    while (i < n && /\s/.test(trimmed[i] ?? "")) i += 1;
    if (i >= n) break;

    const start = i;
    const hasOpenQuote =
      trimmed[i] === '"' || (QUOTE_BEFORE_RE.test(trimmed[i] ?? "") && trimmed[i + 1] === '"');
    if (hasOpenQuote) {
      const quoteOpen = trimmed[i] === '"' ? i : i + 1;
      const prefix = trimmed.slice(start, quoteOpen);
      // Empty double quotes `""` stay an unquoted literal token instead of pairing with a later `"`
      if (trimmed[quoteOpen + 1] !== '"') {
        let close = -1;
        for (let j = quoteOpen + 1; j < n; j += 1) {
          if (trimmed[j] === '"') {
            if (j + 1 === n || QUOTE_AFTER_RE.test(trimmed[j + 1] ?? "")) {
              close = j;
            }
            break;
          }
        }
        if (close !== -1) {
          const inner = trimmed.slice(quoteOpen + 1, close);
          let end = close + 1;
          while (end < n && !/\s/.test(trimmed[end] ?? "")) end += 1;
          const suffix = trimmed.slice(close + 1, end);
          tokens.push({
            origIdx: tokens.length,
            raw: trimmed.slice(start, end),
            text: `${prefix}${inner}${suffix}`,
            quoted: true,
            prefix,
            inner,
            suffix,
          });
          i = end;
          continue;
        }
      }
    }

    const mdLink = tryReadMarkdownLink(trimmed, start);
    if (mdLink) {
      tokens.push({
        origIdx: tokens.length,
        raw: trimmed.slice(start, mdLink.end),
        text: `${mdLink.label}${mdLink.suffix}`,
        quoted: false,
        markdownLink: { label: mdLink.label, url: mdLink.url, suffix: mdLink.suffix },
      });
      i = mdLink.end;
      continue;
    }

    while (i < n && !/\s/.test(trimmed[i] ?? "")) i += 1;
    const raw = trimmed.slice(start, i);
    tokens.push({ origIdx: tokens.length, raw, text: raw, quoted: false });
  }

  return tokens;
}

function innerContainsLink(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed || !/https?:\/\//i.test(trimmed)) return false;
  for (const tok of tokenizeQuickCapture(trimmed)) {
    if (tok.markdownLink) return true;
    if (!tok.quoted && parseBareUrlToken(tok.raw)) return true;
  }
  return false;
}

function addExtractedLink(
  links: ParsedQuickLink[],
  seenLinkKeys: Set<string>,
  url: string,
  preferredTitle?: string,
): void {
  if (links.length >= MAX_ITEM_LINKS) return;
  const key = normalizeItemLinkKey(url);
  if (seenLinkKeys.has(key)) return;
  seenLinkKeys.add(key);
  const title = (preferredTitle?.trim() || shortAddress(url)).slice(0, MAX_ITEM_LINK_TITLE_LEN);
  links.push({
    url,
    title,
    kind: inferItemLinkKind(url),
  });
}

function trimTrailingSeparatorBeforeUrl(
  tokens: RawToken[],
  onTrimmed?: (tok: RawToken) => void,
): void {
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (last && !last.quoted && !last.isLinkLabel && /^[-–—]+$/.test(last.raw)) {
      tokens.pop();
      onTrimmed?.(last);
    } else {
      break;
    }
  }
}

/**
 * Extracts unquoted web addresses (`https://…`) and Markdown links (`[Label](https://…)`) from
 * a plain item title without interpreting quick-capture keywords like `tomorrow` or `#space`.
 * Quoted links (`"https://…"`) stay literal in the title with their outer quotes removed.
 */
export function extractLinksFromTitle(raw: string): { title: string; links: ParsedQuickLink[] } {
  const trimmed = raw.trim();
  if (!trimmed || !/https?:\/\//i.test(trimmed)) {
    return { title: trimmed, links: [] };
  }

  const tokens = tokenizeQuickCapture(trimmed);
  const links: ParsedQuickLink[] = [];
  const seenLinkKeys = new Set<string>();
  const kept: RawToken[] = [];
  let strippedBareUrlAtEnd = false;

  for (const tok of tokens) {
    if (tok.quoted) {
      if (innerContainsLink(tok.inner ?? tok.text)) {
        tok.protectsKeyword = true;
      }
      kept.push(tok);
      strippedBareUrlAtEnd = false;
      continue;
    }
    if (tok.markdownLink) {
      addExtractedLink(links, seenLinkKeys, tok.markdownLink.url, tok.markdownLink.label);
      kept.push({ ...tok, isLinkLabel: true });
      strippedBareUrlAtEnd = false;
      continue;
    }
    const bare = parseBareUrlToken(tok.raw);
    if (bare) {
      addExtractedLink(links, seenLinkKeys, bare.url);
      strippedBareUrlAtEnd = true;
      continue;
    }
    kept.push(tok);
    strippedBareUrlAtEnd = false;
  }

  if (strippedBareUrlAtEnd) {
    trimTrailingSeparatorBeforeUrl(kept);
  }

  const cleanedTitle = kept.map(renderToken).join(" ").trim();
  if (!cleanedTitle && links[0]) {
    return { title: shortAddress(links[0].url), links };
  }
  return { title: cleanedTitle || trimmed, links };
}

function splitWhitespaceTokens(text: string): string[] {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

function matchPass1MultiWordAt(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean }>,
  i: number,
): { length: number } | null {
  const tok = tokens[i];
  if (!tok || tok.quoted) return null;
  const lower = tok.raw.toLowerCase();

  if (lower === "every") {
    const matched = matchEveryPhraseAt(tokens, i);
    if (matched) return { length: matched.length };
  }

  if (lower === "next") {
    const t1 = tokens[i + 1];
    if (t1 && !t1.quoted && WEEKDAY_MAP[t1.raw.toLowerCase()] !== undefined) {
      return { length: 2 };
    }
  }

  return null;
}

function isSingleTokenKeywordOrWarning(
  rawTok: string,
  todayKey: string,
  normalizedSpaces: readonly QuickParseSpaceLike[],
  eligibleLabels: readonly QuickParseLabelLike[],
  effectiveLabelSpaceId: string | null,
  allowAgent: boolean,
): boolean {
  const lower = rawTok.toLowerCase();

  const estDiag = diagnoseEstimateToken(rawTok, lower);
  if (estDiag.minutes !== undefined || estDiag.warning) return true;

  const dueDiag = diagnoseDueToken(rawTok, lower, todayKey);
  if (dueDiag.dueDateKey || dueDiag.warning) return true;

  if (
    lower === "today" ||
    lower === "@today" ||
    lower === "tomorrow" ||
    lower === "tmrw" ||
    lower === "@tomorrow"
  ) {
    return true;
  }

  if (/^\+\d+[dw]$/.test(lower)) return true;

  if (
    lower === "p1" ||
    lower === "!urgent" ||
    lower === "p2" ||
    lower === "!high" ||
    lower === "p3" ||
    lower === "!med" ||
    lower === "!medium" ||
    lower === "p4" ||
    lower === "!low"
  ) {
    return true;
  }

  if (lower === "@me" || lower === "@other") return true;
  if (allowAgent && lower === "@agent") return true;
  if (lower === "@morning" || lower === "@afternoon" || lower === "@evening") return true;

  if (rawTok.startsWith("#") && rawTok.length > 1) {
    if (matchQuickSpace(rawTok.slice(1), normalizedSpaces)) {
      return true;
    }
    if (
      eligibleLabels.length > 0 &&
      matchQuickLabel(rawTok.slice(1), eligibleLabels, effectiveLabelSpaceId)
    ) {
      return true;
    }
  }

  return false;
}

function innerContainsKeywordOrWarning(
  inner: string,
  todayKey: string,
  normalizedSpaces: readonly QuickParseSpaceLike[],
  eligibleLabels: readonly QuickParseLabelLike[],
  effectiveLabelSpaceId: string | null,
  allowAgent: boolean,
  hasRepeatRule: boolean,
): boolean {
  if (innerContainsLink(inner)) return true;
  const words = splitWhitespaceTokens(inner);
  if (words.length === 0) return false;

  for (const word of words) {
    if (
      isSingleTokenKeywordOrWarning(
        word,
        todayKey,
        normalizedSpaces,
        eligibleLabels,
        effectiveLabelSpaceId,
        allowAgent,
      )
    ) {
      return true;
    }
  }

  const wordTokens = words.map((raw) => ({ raw, quoted: false }));
  for (let i = 0; i < wordTokens.length; i += 1) {
    if (matchPass1MultiWordAt(wordTokens, i) !== null) return true;
    if (hasRepeatRule && matchRepeatModifierAt(wordTokens, i, todayKey) !== null) return true;
    if (
      i + 2 < words.length &&
      words[i]?.toLowerCase() === "waiting" &&
      words[i + 1]?.toLowerCase() === "for"
    ) {
      return true;
    }
  }

  return false;
}

function hasNonEmptyTitleBeforeIndex(
  tokens: ReadonlyArray<{ raw: string; text: string; quoted: boolean }>,
  idx: number,
): boolean {
  let end = idx;
  while (end > 0) {
    const last = tokens[end - 1];
    if (last && !last.quoted && /^[,;\-–—]+$/.test(last.raw)) {
      end -= 1;
    } else {
      break;
    }
  }
  if (end === 0) return false;
  if (end > 1) return true;
  const only = tokens[0];
  if (!only) return false;
  const cleaned = !only.quoted ? only.text.replace(/[,;]+$/, "") : only.text;
  return cleaned.trim().length > 0;
}

function renderToken(tok: RawToken): string {
  return tok.quoted && !tok.protectsKeyword ? tok.raw : tok.text;
}

function diagnoseEstimateToken(
  rawTok: string,
  lower: string,
): { minutes?: number; warning?: QuickParseWarning } {
  const valid = parseEstimateToken(lower);
  if (valid !== undefined) return { minutes: valid };

  const isEstPrefix = lower.startsWith("est:") && lower.length > 4;
  const isTildeTime =
    /^~\d+(?:\.\d+)?(?:h(?:\d+(?:m(?:ins?)?)?)?|hrs?|hours?|m(?:ins?|inutes?)?|d(?:ays?)?|w(?:ks?|eeks?)?)$/.test(
      lower,
    );
  if (!isEstPrefix && !isTildeTime) return {};

  const compound = /^(?:~|est:)(\d+)h(\d{1,2})m$/.exec(lower);
  if (compound) {
    const h = Number(compound[1]);
    const m = Number(compound[2]);
    if (h === 0 && m === 0) {
      return { warning: { token: rawTok, reason: `${rawTok} must be at least 1m` } };
    }
    if (m >= 1 && m <= 59 && h * 60 + m > MAX_ESTIMATED_MINUTES) {
      return { warning: { token: rawTok, reason: `${rawTok} is over the 400-hour limit` } };
    }
  }

  const single =
    /^(?:~|est:)(\d+(?:\.\d+)?)(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks)$/.exec(
      lower,
    );
  if (single) {
    const amount = Number(single[1]);
    const unit = single[2] ?? "";
    if (Number.isFinite(amount)) {
      const multiplier = unit.startsWith("w")
        ? WORK_WEEK_MINUTES
        : unit.startsWith("d")
          ? WORK_DAY_MINUTES
          : unit.startsWith("h")
            ? 60
            : 1;
      const mins = Math.round(amount * multiplier);
      if (mins < 1) {
        return { warning: { token: rawTok, reason: `${rawTok} must be at least 1m` } };
      }
      if (mins > MAX_ESTIMATED_MINUTES) {
        return { warning: { token: rawTok, reason: `${rawTok} is over the 400-hour limit` } };
      }
    }
  }

  return {
    warning: {
      token: rawTok,
      reason: `${rawTok} wasn't understood as a time (try ~30m, ~1.5h, ~2d, or ~1w)`,
    },
  };
}

function diagnoseTwoWordEstimate(
  firstRaw: string,
  firstLower: string,
  secondRaw: string,
  secondLower: string,
): { minutes?: number; warning?: QuickParseWarning; matched: boolean } {
  if (!ESTIMATE_UNIT_WORD_RE.test(secondLower)) return { matched: false };
  const numMatch = /^(?:~|est:)(\d+(?:\.\d+)?|a)$/.exec(firstLower);
  if (!numMatch) return { matched: false };
  const rawVal = numMatch[1] ?? "";
  // "~a day" and "~a week" mean 1 day / 1 week; ignore "~a m" or ambiguous single-letter units
  if (rawVal === "a" && !/^(?:minute|hour|day|week)$/.test(secondLower)) {
    return { matched: false };
  }
  const combinedRaw = `${firstRaw} ${secondRaw}`;
  const combinedLower = `${firstLower.startsWith("est:") ? "est:" : "~"}${rawVal === "a" ? "1" : rawVal}${secondLower}`;
  const diag = diagnoseEstimateToken(combinedRaw, combinedLower);
  return { ...diag, matched: true };
}

function diagnoseDueToken(
  rawTok: string,
  lower: string,
  todayKey: string,
): { dueDateKey?: string; warning?: QuickParseWarning } {
  if (!lower.startsWith("due:") || lower.length <= 4) return {};
  const valid = parseDueToken(lower, todayKey);
  if (valid) return { dueDateKey: valid };

  const spec = lower.slice(4);
  if (/^\d{4}-\d{2}-\d{2}$/.test(spec)) {
    return {
      warning: { token: rawTok, reason: `${rawTok} isn't a valid calendar date` },
    };
  }
  if (/^\+\d+d$/.test(spec)) {
    return {
      warning: { token: rawTok, reason: `${rawTok} is out of range (use due:+1d to due:+365d)` },
    };
  }
  if (/^\+\d+w$/.test(spec)) {
    return {
      warning: { token: rawTok, reason: `${rawTok} is out of range (use due:+1w to due:+52w)` },
    };
  }
  return {
    warning: {
      token: rawTok,
      reason: `${rawTok} wasn't understood as a date (try due:fri, due:+3d, or due:YYYY-MM-DD)`,
    },
  };
}

type TrailingRepeatTailPart =
  | { kind: "modifier"; mod: RepeatModifierMatch; modIndex: number; length: number }
  | { kind: "clock"; startTime: string; length: number };

/**
 * Checks whether tokens `[start .. tokens.length - 1]` consist solely of repeat modifiers
 * (`until <date>`, `for <N> times`, `not from <d1> to <d2>`) optionally interleaved with at most
 * one clock time span (e.g. `daily 9:00 until jan 10` or `weekly at 3 pm for 5 times`).
 */
function parseTrailingRepeatTail(
  tokens: ReadonlyArray<{ raw: string; quoted: boolean; isLinkLabel?: boolean; origIdx?: number }>,
  start: number,
  todayKey: string,
  options: { allowClock?: boolean; requireContiguous?: boolean } = {},
): { parts: TrailingRepeatTailPart[]; modifiers: RepeatModifierMatch[] } | null {
  const parts: TrailingRepeatTailPart[] = [];
  const modifiers: RepeatModifierMatch[] = [];
  let hasClock = false;
  let cursor = start;
  while (cursor < tokens.length) {
    const matched = matchRepeatModifierAt(tokens, cursor, todayKey);
    if (matched) {
      parts.push({
        kind: "modifier",
        mod: matched,
        modIndex: modifiers.length,
        length: matched.length,
      });
      modifiers.push(matched);
      cursor += matched.length;
      continue;
    }
    if (options.allowClock && !hasClock) {
      const clk = matchClockTimeSpanAt(tokens, cursor, options.requireContiguous ?? false);
      if (clk) {
        hasClock = true;
        parts.push({ kind: "clock", startTime: clk.startTime, length: clk.length });
        cursor += clk.length;
        continue;
      }
    }
    return null;
  }
  return { parts, modifiers };
}

function applyRepeatModifiers(
  rule: RepeatRule,
  modifiers: readonly RepeatModifierMatch[],
  addWarning: (warning: QuickParseWarning) => void,
): { rule: RepeatRule; failedIndices: Set<number> } {
  let nextRule: RepeatRule = { ...rule };
  const breaks: RepeatBreak[] = [...(rule.breaks ?? [])];
  const failedIndices = new Set<number>();

  for (let idx = 0; idx < modifiers.length; idx += 1) {
    const mod = modifiers[idx];
    if (!mod) continue;
    if (mod.warning) {
      addWarning(mod.warning);
      failedIndices.add(idx);
      continue;
    }
    if (mod.kind === "until" && mod.until) {
      if (!nextRule.until) {
        nextRule = { ...nextRule, until: mod.until };
      } else {
        addWarning({
          token: mod.token ?? `until ${mod.until}`,
          reason: "A repeat can only have one end date",
        });
        failedIndices.add(idx);
      }
    } else if (mod.kind === "count" && mod.count !== undefined) {
      if (nextRule.count === undefined) {
        nextRule = { ...nextRule, count: mod.count };
      } else {
        addWarning({
          token: mod.token ?? `for ${mod.count} times`,
          reason: "A repeat can only have one repeat count",
        });
        failedIndices.add(idx);
      }
    } else if (mod.kind === "break" && mod.brk) {
      if (breaks.length < MAX_REPEAT_BREAKS) {
        breaks.push(mod.brk);
      } else {
        addWarning({
          token: `not from ${mod.brk.from} to ${mod.brk.to}`,
          reason: `You can add at most ${MAX_REPEAT_BREAKS} repeat breaks.`,
        });
        failedIndices.add(idx);
      }
    }
  }

  if (breaks.length > 0) {
    breaks.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    nextRule = { ...nextRule, breaks };
  }

  return { rule: nextRule, failedIndices };
}

/**
 * Lightweight zero-dependency natural-language quick-capture parser shared across Web and CLI.
 * Supports:
 * - Schedule: `today`, `tomorrow`, `next mon`..`next sun`, `+Nd`, `+Nw`
 * - Due date: `due:today`, `due:tomorrow`, `due:fri`, `due:+3d`, `due:+2w`, `due:YYYY-MM-DD`
 * - Effort estimate: `~30m`, `~1h`, `~1.5h`, `~2h30m`, `est:45m` (1..480m)
 * - Recurrence: `every day|weekday|week|month|year`, `every <N> days|weekdays|weeks|months|years`,
 *   `every other ...`, `every mon, thu`, `every monday and thursday`, `every 2 weeks on mon and thu`,
 *   `every first tue`, `every last fri`, `every last day`, trailing `daily|weekly|monthly|yearly`,
 *   plus `until <date>`, `for <N> times`, and `not from <d1> to <d2>`
 * - Priority: `p1`/`!urgent`..`p4`/`!low`
 * - Space & labels: `#space` (slug or lowercase name), `#label` (matching Space or global)
 * - Waiting on & day slot: `@me`, `@agent` (when `allowAgent`), `@other`, trailing `waiting for <person>`, `@morning`, `@afternoon`, `@evening`
 * - Escaping: wrap literal keywords or phrases in `"..."` to keep them in the title (quotes around ordinary words stay as typed)
 */
export interface ParseQuickCaptureOptions {
  /** When false (Agents module disabled), leave `@agent` as literal text instead of stripping/parsing it. */
  allowAgent?: boolean;
  /** Optional current Space context so Space-scoped `#label` beats a global label of the same name. */
  defaultSpaceId?: string | null;
  /** Optional target calendar day when adding onto a specific day (used when a clock time is typed without a day). */
  defaultDateKey?: string;
  /**
   * When true (e.g. applying typed quick-capture tokens onto a template that already has a title),
   * metadata-only lines like `due:fri #vip` keep their parsed fields and return an empty `title`
   * instead of falling back to treating the raw line as a literal title.
   */
  allowEmptyTitle?: boolean;
}

export function parseQuickCapture(
  raw: string,
  todayKey: string,
  spaces: ReadonlyArray<SpaceWithMeta | QuickParseSpaceLike> = [],
  labels: ReadonlyArray<QuickParseLabelLike> = [],
  options: ParseQuickCaptureOptions = {},
): ParsedQuickCapture {
  const allowAgent = options.allowAgent !== false;
  const trimmed = raw.trim();
  let scheduledFor: string | undefined;
  let startTime: string | undefined;
  let dueDateKey: string | undefined;
  let dueAt: string | undefined;
  let estimatedMinutes: number | undefined;
  let daySlot: DaySlot | undefined;
  let repeatRule: RepeatRule | undefined;
  let priority: ItemPriority | undefined;
  let spaceId: string | undefined;
  let spaceName: string | undefined;
  let waitingOn: WaitingOn | undefined;
  let waitingNote: string | undefined;
  const warnings: QuickParseWarning[] = [];
  const seenWarnings = new Set<string>();
  const addWarning = (warning: QuickParseWarning) => {
    const key = `${warning.token}:${warning.reason}`;
    if (seenWarnings.has(key)) return;
    seenWarnings.add(key);
    warnings.push(warning);
  };

  const rawTokens = tokenizeQuickCapture(trimmed);
  const consumedKind: ConsumedKind[] = rawTokens.map(() => null);
  const markConsumed = (tok: RawToken, kind: Exclude<ConsumedKind, null>) => {
    consumedKind[tok.origIdx] = kind;
  };

  // Mark quoted tokens that prevented a multi-word schedule/repeat phrase across neighboring tokens
  for (let idx = 0; idx < rawTokens.length; idx += 1) {
    const tok = rawTokens[idx];
    if (!tok?.quoted) continue;
    const unquotedParts = splitWhitespaceTokens(tok.text);
    if (unquotedParts.length === 0) continue;
    const leftStart = Math.max(0, idx - 6);
    const left = rawTokens.slice(leftStart, idx);
    const right = rawTokens.slice(idx + 1, idx + 7);
    const virtual = [
      ...left,
      ...unquotedParts.map((part) => ({ raw: part, quoted: false })),
      ...right,
    ];
    const spanStart = left.length;
    const spanEnd = spanStart + unquotedParts.length - 1;
    for (let v = 0; v < virtual.length; v += 1) {
      const m = matchPass1MultiWordAt(virtual, v);
      if (m && v <= spanEnd && v + m.length - 1 >= spanStart) {
        tok.protectsKeyword = true;
        break;
      }
    }
  }

  // 1. Multi-word phrases across whole unquoted tokens only (never matches before `'`, `’`, or `-`)
  const afterMultiWord: RawToken[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (!tok) continue;
    if (!tok.quoted) {
      const lower = tok.raw.toLowerCase();

      if (lower === "every") {
        const matched = matchEveryPhraseAt(rawTokens, i);
        if (matched) {
          if (matched.warning) {
            addWarning(matched.warning);
            for (let j = 0; j < matched.length; j += 1) {
              const part = rawTokens[i + j];
              if (part) afterMultiWord.push(part);
            }
            i += matched.length - 1;
            continue;
          }
          if (matched.rule && !repeatRule) {
            repeatRule = matched.rule;
            for (let j = 0; j < matched.length; j += 1) {
              const part = rawTokens[i + j];
              if (part) markConsumed(part, "schedule");
            }
            i += matched.length - 1;
            continue;
          }
        }
      }

      if (lower === "next") {
        const t1 = rawTokens[i + 1];
        if (t1 && !t1.quoted) {
          const dow = WEEKDAY_MAP[t1.raw.toLowerCase()];
          if (dow !== undefined && !scheduledFor) {
            scheduledFor = nextWeekdayDateKey(todayKey, dow);
            markConsumed(tok, "schedule");
            markConsumed(t1, "schedule");
            i += 1;
            continue;
          }
        }
      }
    }

    afterMultiWord.push(tok);
  }

  const normalizedSpaces = spaces.map(unwrapSpace);
  const hasCandidateRepeat =
    Boolean(repeatRule) ||
    afterMultiWord.some(
      (t) => !t.quoted && SINGLE_REPEAT_WORD_MAP[t.raw.toLowerCase()] !== undefined,
    );

  // Protect date keywords (`today`, `tomorrow`, `tmrw`) that sit inside a valid repeat `until ...`
  // or `not from <d1> to <d2>` modifier span so Pass 2 never steals them as `scheduledFor`.
  const protectedRepeatModifierIndices = new Set<number>();
  if (hasCandidateRepeat) {
    for (let i = 0; i < afterMultiWord.length; i += 1) {
      const tok = afterMultiWord[i];
      if (!tok || tok.quoted) continue;
      const lower = tok.raw.toLowerCase();
      if (lower !== "until" && lower !== "not") continue;
      const matched = matchRepeatModifierAt(afterMultiWord, i, todayKey);
      if (matched) {
        for (let k = i; k < i + matched.length; k += 1) {
          protectedRepeatModifierIndices.add(k);
        }
        i += matched.length - 1;
      }
    }
  }

  // 2. First pass: extract URLs/links, dates, due, effort, priorities, waiting on, day slot, and #space
  const afterSpacePass: RawToken[] = [];
  const links: ParsedQuickLink[] = [];
  const seenLinkKeys = new Set<string>();
  let strippedBareUrlAtEnd = false;

  for (let i = 0; i < afterMultiWord.length; i += 1) {
    const tok = afterMultiWord[i];
    if (!tok) continue;
    if (tok.quoted) {
      afterSpacePass.push(tok);
      strippedBareUrlAtEnd = false;
      continue;
    }

    if (tok.markdownLink) {
      addExtractedLink(links, seenLinkKeys, tok.markdownLink.url, tok.markdownLink.label);
      afterSpacePass.push({ ...tok, isLinkLabel: true });
      strippedBareUrlAtEnd = false;
      continue;
    }

    const bareUrl = parseBareUrlToken(tok.raw);
    if (bareUrl) {
      addExtractedLink(links, seenLinkKeys, bareUrl.url);
      markConsumed(tok, "meta");
      strippedBareUrlAtEnd = true;
      continue;
    }

    const lower = tok.raw.toLowerCase();
    const nextTok = afterMultiWord[i + 1];
    const inProtectedRepeatModifier = protectedRepeatModifierIndices.has(i);

    if (nextTok && !nextTok.quoted) {
      const twoWordEst = diagnoseTwoWordEstimate(
        tok.raw,
        lower,
        nextTok.raw,
        nextTok.raw.toLowerCase(),
      );
      if (twoWordEst.matched) {
        if (twoWordEst.warning) {
          addWarning(twoWordEst.warning);
          afterSpacePass.push(tok, nextTok);
          i += 1;
          continue;
        }
        if (twoWordEst.minutes !== undefined && estimatedMinutes === undefined) {
          estimatedMinutes = twoWordEst.minutes;
          markConsumed(tok, "meta");
          markConsumed(nextTok, "meta");
          i += 1;
          continue;
        }
      }
    }

    const estDiag = diagnoseEstimateToken(tok.raw, lower);
    if (estDiag.warning) {
      addWarning(estDiag.warning);
      afterSpacePass.push(tok);
      continue;
    }
    if (estDiag.minutes !== undefined && estimatedMinutes === undefined) {
      estimatedMinutes = estDiag.minutes;
      markConsumed(tok, "meta");
      continue;
    }

    const dueDiag = diagnoseDueToken(tok.raw, lower, todayKey);
    if (dueDiag.warning) {
      addWarning(dueDiag.warning);
      afterSpacePass.push(tok);
      continue;
    }
    if (dueDiag.dueDateKey && !dueDateKey) {
      dueDateKey = dueDiag.dueDateKey;
      dueAt = `${dueDiag.dueDateKey}T23:59:59.000Z`;
      markConsumed(tok, "meta");
      continue;
    }

    if (!inProtectedRepeatModifier && !scheduledFor && (lower === "today" || lower === "@today")) {
      scheduledFor = todayKey;
      markConsumed(tok, "schedule");
      continue;
    }
    if (
      !inProtectedRepeatModifier &&
      !scheduledFor &&
      (lower === "tomorrow" || lower === "tmrw" || lower === "@tomorrow")
    ) {
      scheduledFor = shiftDateKey(todayKey, 1);
      markConsumed(tok, "schedule");
      continue;
    }

    if (/^\+\d+d$/.test(lower)) {
      const plusDays = /^\+([1-9]\d{0,2})d$/.exec(lower);
      const n = plusDays ? Number(plusDays[1]) : 0;
      if (plusDays && n >= 1 && n <= 365) {
        if (!scheduledFor) {
          scheduledFor = shiftDateKey(todayKey, n);
          markConsumed(tok, "schedule");
          continue;
        }
      } else {
        addWarning({
          token: tok.raw,
          reason: `${tok.raw} is out of range (use +1d to +365d)`,
        });
        afterSpacePass.push(tok);
        continue;
      }
    }

    if (/^\+\d+w$/.test(lower)) {
      const plusWeeks = /^\+([1-9]\d?)w$/.exec(lower);
      const n = plusWeeks ? Number(plusWeeks[1]) : 0;
      if (plusWeeks && n >= 1 && n <= 52) {
        if (!scheduledFor) {
          scheduledFor = shiftDateKey(todayKey, n * 7);
          markConsumed(tok, "schedule");
          continue;
        }
      } else {
        addWarning({
          token: tok.raw,
          reason: `${tok.raw} is out of range (use +1w to +52w)`,
        });
        afterSpacePass.push(tok);
        continue;
      }
    }

    if (!priority && (lower === "p1" || lower === "!urgent")) {
      priority = "urgent";
      markConsumed(tok, "meta");
      continue;
    }
    if (!priority && (lower === "p2" || lower === "!high")) {
      priority = "high";
      markConsumed(tok, "meta");
      continue;
    }
    if (!priority && (lower === "p3" || lower === "!med" || lower === "!medium")) {
      priority = "medium";
      markConsumed(tok, "meta");
      continue;
    }
    if (!priority && (lower === "p4" || lower === "!low")) {
      priority = "low";
      markConsumed(tok, "meta");
      continue;
    }

    if (!waitingOn && lower === "@me") {
      waitingOn = "me";
      markConsumed(tok, "meta");
      continue;
    }
    if (!waitingOn && allowAgent && lower === "@agent") {
      waitingOn = "agent";
      markConsumed(tok, "meta");
      continue;
    }
    if (!waitingOn && lower === "@other") {
      waitingOn = "other";
      markConsumed(tok, "meta");
      continue;
    }

    if (!daySlot && (lower === "@morning" || lower === "@afternoon" || lower === "@evening")) {
      daySlot = lower.slice(1) as DaySlot;
      markConsumed(tok, "schedule");
      continue;
    }

    if (!spaceId && tok.raw.startsWith("#") && tok.raw.length > 1) {
      const matched = matchQuickSpace(tok.raw.slice(1), normalizedSpaces);
      if (matched) {
        spaceId = matched.id;
        spaceName = matched.name;
        markConsumed(tok, "meta");
        continue;
      }
    }

    afterSpacePass.push(tok);
    strippedBareUrlAtEnd = false;
  }

  // 3. Second pass: match remaining unquoted #tokens against eligible labels (same Space first, then global)
  const labelIds: string[] = [];
  const labelNames: string[] = [];
  const seenLabelIds = new Set<string>();
  const keptTokens: RawToken[] = [];

  const effectiveLabelSpaceId = spaceId ?? options.defaultSpaceId ?? null;
  const eligibleLabels =
    labels.length > 0
      ? labels.filter((l) => l.spaceId === null || l.spaceId === effectiveLabelSpaceId)
      : [];
  for (const tok of afterSpacePass) {
    if (
      !tok.quoted &&
      !tok.isLinkLabel &&
      eligibleLabels.length > 0 &&
      tok.raw.startsWith("#") &&
      tok.raw.length > 1 &&
      labelIds.length < 20
    ) {
      const matched = matchQuickLabel(tok.raw.slice(1), eligibleLabels, effectiveLabelSpaceId);
      if (matched) {
        if (!seenLabelIds.has(matched.id)) {
          seenLabelIds.add(matched.id);
          labelIds.push(matched.id);
          labelNames.push(matched.name);
        }
        markConsumed(tok, "meta");
        continue;
      }
    }
    keptTokens.push(tok);
  }

  // 4. Trailing unquoted "waiting for <person/detail>" (only when not already waiting on me/agent)
  // First mark quoted tokens that protected keywords, repeat words, or "waiting for"
  for (let idx = 0; idx < keptTokens.length; idx += 1) {
    const tok = keptTokens[idx];
    if (!tok?.quoted || tok.protectsKeyword) continue;

    if (
      innerContainsKeywordOrWarning(
        tok.inner ?? tok.text,
        todayKey,
        normalizedSpaces,
        eligibleLabels,
        effectiveLabelSpaceId,
        allowAgent,
        Boolean(repeatRule),
      )
    ) {
      tok.protectsKeyword = true;
      continue;
    }

    // Check if quoting protected a trailing `daily|weekly|monthly|yearly` (with optional repeat modifiers / clock time)
    if (!repeatRule && idx >= 1) {
      const unquotedParts = splitWhitespaceTokens(tok.text);
      const firstWord = unquotedParts[0]?.toLowerCase();
      if (firstWord && SINGLE_REPEAT_WORD_MAP[firstWord]) {
        const virtualAfter = [
          ...unquotedParts.slice(1).map((part) => ({ raw: part, quoted: false })),
          ...keptTokens.slice(idx + 1),
        ];
        if (
          parseTrailingRepeatTail(virtualAfter, 0, todayKey, {
            allowClock: !startTime,
            requireContiguous: false,
          }) !== null
        ) {
          tok.protectsKeyword = true;
          continue;
        }
      }
    }

    // Check if quoting protected a cross-token repeat modifier (`"until" jan 10`, `until "jan 10"`)
    if (repeatRule) {
      const unquotedParts = splitWhitespaceTokens(tok.text);
      if (unquotedParts.length > 0) {
        const leftStart = Math.max(0, idx - 4);
        const left = keptTokens.slice(leftStart, idx);
        const right = keptTokens.slice(idx + 1, idx + 6);
        const virtual = [
          ...left,
          ...unquotedParts.map((part) => ({ raw: part, quoted: false })),
          ...right,
        ];
        const spanStart = left.length;
        const spanEnd = spanStart + unquotedParts.length - 1;
        let protectedMod = false;
        for (let v = 0; v < virtual.length; v += 1) {
          const m = matchRepeatModifierAt(virtual, v, todayKey);
          if (m && v <= spanEnd && v + m.length - 1 >= spanStart) {
            protectedMod = true;
            break;
          }
        }
        if (protectedMod) {
          tok.protectsKeyword = true;
          continue;
        }
      }
    }

    if (!waitingOn || waitingOn === "other") {
      const unquotedParts = splitWhitespaceTokens(tok.text);
      if (unquotedParts.length > 0) {
        const virtual = [
          ...keptTokens.slice(0, idx),
          ...unquotedParts.map((part) => ({ raw: part, text: part, quoted: false })),
          ...keptTokens.slice(idx + 1),
        ];
        const spanStart = idx;
        const spanEnd = idx + unquotedParts.length - 1;
        const minWaitingIdx = options.allowEmptyTitle ? 0 : 1;
        for (
          let w = Math.max(minWaitingIdx, spanStart - 1);
          w <= Math.min(spanEnd, virtual.length - 3);
          w += 1
        ) {
          const wTok = virtual[w];
          const fTok = virtual[w + 1];
          if (
            wTok &&
            fTok &&
            !wTok.quoted &&
            !fTok.quoted &&
            wTok.raw.toLowerCase() === "waiting" &&
            fTok.raw.toLowerCase() === "for" &&
            (options.allowEmptyTitle || hasNonEmptyTitleBeforeIndex(virtual, w)) &&
            virtual
              .slice(w + 2)
              .map((t) => t.text)
              .join(" ")
              .trim().length > 0
          ) {
            tok.protectsKeyword = true;
            break;
          }
        }
      }
    }
  }

  let titleTokens = keptTokens;
  if (!waitingOn || waitingOn === "other") {
    const minWaitingIdx = options.allowEmptyTitle ? 0 : 1;
    for (let idx = keptTokens.length - 3; idx >= minWaitingIdx; idx -= 1) {
      const wTok = keptTokens[idx];
      const fTok = keptTokens[idx + 1];
      if (
        wTok &&
        fTok &&
        !wTok.quoted &&
        !fTok.quoted &&
        wTok.raw.toLowerCase() === "waiting" &&
        fTok.raw.toLowerCase() === "for"
      ) {
        const candidateNote = keptTokens
          .slice(idx + 2)
          .map(renderToken)
          .join(" ")
          .trim();
        const candidateTitleTokens = keptTokens.slice(0, idx);
        while (candidateTitleTokens.length > 0) {
          const last = candidateTitleTokens[candidateTitleTokens.length - 1];
          if (last && !last.quoted && /^[,;\-–—]+$/.test(last.raw)) {
            candidateTitleTokens.pop();
          } else {
            break;
          }
        }
        const lastTitle = candidateTitleTokens[candidateTitleTokens.length - 1];
        if (lastTitle && !lastTitle.quoted && /[,;]+$/.test(lastTitle.text)) {
          const stripped = lastTitle.text.replace(/[,;]+$/, "");
          if (stripped) {
            candidateTitleTokens[candidateTitleTokens.length - 1] = {
              ...lastTitle,
              text: stripped,
            };
          } else {
            candidateTitleTokens.pop();
          }
        } else if (lastTitle?.quoted && lastTitle.suffix && /[,;]+$/.test(lastTitle.suffix)) {
          const strippedSuffix = lastTitle.suffix.replace(/[,;]+$/, "");
          candidateTitleTokens[candidateTitleTokens.length - 1] = {
            ...lastTitle,
            raw: `${lastTitle.prefix ?? ""}"${lastTitle.inner ?? ""}"${strippedSuffix}`,
            text: `${lastTitle.prefix ?? ""}${lastTitle.inner ?? ""}${strippedSuffix}`,
            suffix: strippedSuffix,
          };
        }
        const candidateTitle = candidateTitleTokens.map(renderToken).join(" ").trim();
        if ((options.allowEmptyTitle || candidateTitle) && candidateNote) {
          waitingOn = "other";
          waitingNote = candidateNote;
          for (const consumedTok of keptTokens.slice(idx)) {
            markConsumed(consumedTok, "meta");
          }
          titleTokens = candidateTitleTokens;
        }
        break;
      }
    }
  }

  if (strippedBareUrlAtEnd) {
    trimTrailingSeparatorBeforeUrl(titleTokens, (tok) => markConsumed(tok, "meta"));
  }

  // 5. Trailing single-word repeat (`daily`, `weekly`, `monthly`, `yearly`) and repeat modifiers
  // (`until <date>`, `for <N> times`, `not from <d1> to <d2>`), allowing an interleaved clock time.
  let defaultedScheduleFromClockTime = false;
  const extractTrailingSingleWordRepeat = () => {
    if (repeatRule) return;
    // Re-check quoted trailing repeat words now that earlier metadata has been extracted
    for (let idx = 1; idx < titleTokens.length; idx += 1) {
      const tok = titleTokens[idx];
      if (!tok?.quoted || tok.protectsKeyword) continue;
      const unquotedParts = splitWhitespaceTokens(tok.text);
      const firstWord = unquotedParts[0]?.toLowerCase();
      if (firstWord && SINGLE_REPEAT_WORD_MAP[firstWord]) {
        const virtualAfter = [
          ...unquotedParts.slice(1).map((part) => ({ raw: part, quoted: false })),
          ...titleTokens.slice(idx + 1),
        ];
        if (
          parseTrailingRepeatTail(virtualAfter, 0, todayKey, {
            allowClock: !startTime,
            requireContiguous: false,
          }) !== null
        ) {
          tok.protectsKeyword = true;
        }
      }
    }

    // Only recognize `daily|weekly|monthly|yearly` when preceded by title text and followed ONLY
    // by repeat modifiers and/or a clock time (other metadata tokens were already extracted).
    for (let idx = titleTokens.length - 1; idx >= 1; idx -= 1) {
      const tok = titleTokens[idx];
      if (!tok || tok.quoted || tok.isLinkLabel) continue;
      const freq = SINGLE_REPEAT_WORD_MAP[tok.raw.toLowerCase()];
      if (!freq) continue;
      const tail = parseTrailingRepeatTail(titleTokens, idx + 1, todayKey, {
        allowClock: !startTime,
        requireContiguous: true,
      });
      if (tail !== null && hasNonEmptyTitleBeforeIndex(titleTokens, idx)) {
        const baseRule: RepeatRule = { frequency: freq, interval: 1, from: "scheduled" };
        const { rule: updatedRule, failedIndices } = applyRepeatModifiers(
          baseRule,
          tail.modifiers,
          addWarning,
        );
        repeatRule = updatedRule;
        markConsumed(tok, "schedule");
        const keptTail: RawToken[] = [];
        let cursor = idx + 1;
        for (const part of tail.parts) {
          const slice = titleTokens.slice(cursor, cursor + part.length);
          if (part.kind === "clock") {
            startTime = part.startTime;
            if (!scheduledFor) {
              scheduledFor = options.defaultDateKey ?? todayKey;
              defaultedScheduleFromClockTime = true;
            }
            for (const token of slice) markConsumed(token, "schedule");
          } else if (failedIndices.has(part.modIndex)) {
            keptTail.push(...slice);
          } else {
            for (const token of slice) markConsumed(token, "schedule");
          }
          cursor += part.length;
        }
        titleTokens = [...titleTokens.slice(0, idx), ...keptTail];
        break;
      }
    }
  };

  if (!repeatRule) {
    extractTrailingSingleWordRepeat();
  } else {
    // Repeat rule came from `every ...`: extract any `until`, `for N times`, or `not from ... to ...` modifiers
    const afterModifiers: RawToken[] = [];
    for (let i = 0; i < titleTokens.length; i += 1) {
      const tok = titleTokens[i];
      if (!tok) continue;
      if (tok.isLinkLabel) {
        afterModifiers.push(tok);
        continue;
      }
      const matched = matchRepeatModifierAt(titleTokens, i, todayKey);
      if (matched) {
        const { rule: updatedRule, failedIndices } = applyRepeatModifiers(
          repeatRule,
          [matched],
          addWarning,
        );
        repeatRule = updatedRule;
        if (failedIndices.has(0)) {
          for (let j = 0; j < matched.length; j += 1) {
            const part = titleTokens[i + j];
            if (part) afterModifiers.push(part);
          }
        } else {
          for (let j = 0; j < matched.length; j += 1) {
            const part = titleTokens[i + j];
            if (part) markConsumed(part, "schedule");
          }
        }
        i += matched.length - 1;
        continue;
      }
      afterModifiers.push(tok);
    }
    titleTokens = afterModifiers;
  }

  // 6. Clock time ("14:30", "9:00", "at 3pm", "3 pm", "2:30pm", "at 9") strictly at the trailing
  // metadata edge or directly next to a day/repeat/time-of-day token so middle-of-title numbers stay intact.
  const matchedClockIndices = new Set<number>();
  if (!startTime) {
    for (let i = titleTokens.length - 1; i >= 0; i -= 1) {
      const match = matchClockTimeSpanAt(titleTokens, i, true);
      if (!match) continue;
      const firstTok = titleTokens[i];
      const lastTok = titleTokens[i + match.length - 1];
      if (!firstTok || !lastTok) continue;
      if (!isClockTimePositionEligible(firstTok.origIdx, lastTok.origIdx, consumedKind)) continue;
      // Prefer the longest match ending at `lastTok` (e.g. "at 3 pm" over "3 pm" or "at 3pm" over "3pm")
      let bestStart = i;
      let bestMatch = match;
      for (let earlier = Math.max(0, i - 2); earlier < i; earlier += 1) {
        const candidate = matchClockTimeSpanAt(titleTokens, earlier, true);
        if (
          candidate &&
          earlier + candidate.length === i + match.length &&
          titleTokens[earlier] &&
          isClockTimePositionEligible(
            (titleTokens[earlier] as RawToken).origIdx,
            lastTok.origIdx,
            consumedKind,
          )
        ) {
          bestStart = earlier;
          bestMatch = candidate;
          break;
        }
      }
      startTime = bestMatch.startTime;
      if (!scheduledFor) {
        scheduledFor = options.defaultDateKey ?? todayKey;
        defaultedScheduleFromClockTime = true;
      }
      for (let k = bestStart; k < bestStart + bestMatch.length; k += 1) {
        matchedClockIndices.add(k);
        const t = titleTokens[k];
        if (t) markConsumed(t, "schedule");
      }
      break;
    }
  }
  if (matchedClockIndices.size > 0) {
    titleTokens = titleTokens.filter((_, idx) => !matchedClockIndices.has(idx));
    // Re-check trailing single-word repeat when a trailing clock time followed it (e.g. "Standup daily 9:00")
    extractTrailingSingleWordRepeat();
  }
  if (defaultedScheduleFromClockTime && repeatRule) {
    scheduledFor = firstOccurrenceOnOrAfter(repeatRule, options.defaultDateKey ?? todayKey);
  }

  // Mark remaining quoted tokens that prevented an eligible clock-time phrase from parsing
  if (!startTime) {
    for (let idx = 0; idx < titleTokens.length; idx += 1) {
      const tok = titleTokens[idx];
      if (!tok?.quoted || tok.protectsKeyword) continue;
      const unquotedParts = splitWhitespaceTokens(tok.text);
      if (unquotedParts.length === 0) continue;
      const virtual = [
        ...titleTokens.slice(0, idx),
        ...unquotedParts.map((part) => ({
          raw: part,
          quoted: false,
          origIdx: tok.origIdx,
        })),
        ...titleTokens.slice(idx + 1),
      ];
      const spanStart = idx;
      const spanEnd = idx + unquotedParts.length - 1;
      for (let v = Math.max(0, spanStart - 2); v <= spanEnd; v += 1) {
        const m = matchClockTimeSpanAt(virtual, v, false);
        if (!m || v + m.length - 1 < spanStart) continue;
        // Require original tokens across the virtual span (outside the expanded quoted token) to be contiguous
        let isContiguous = true;
        for (let k = v; k < v + m.length - 1; k += 1) {
          const curOrig = virtual[k]?.origIdx;
          const nextOrig = virtual[k + 1]?.origIdx;
          if (
            curOrig !== undefined &&
            nextOrig !== undefined &&
            curOrig !== nextOrig &&
            nextOrig !== curOrig + 1
          ) {
            isContiguous = false;
            break;
          }
        }
        if (!isContiguous) continue;
        const firstOrig = virtual[v]?.origIdx ?? tok.origIdx;
        const lastOrig = virtual[v + m.length - 1]?.origIdx ?? tok.origIdx;
        if (isClockTimePositionEligible(firstOrig, lastOrig, consumedKind)) {
          tok.protectsKeyword = true;
          break;
        }
      }
    }
  }

  // Trim trailing connector punctuation left behind when repeat tokens sat after a comma (e.g. "The bins, every mon and thu")
  if (repeatRule) {
    while (titleTokens.length > 0) {
      const last = titleTokens[titleTokens.length - 1];
      if (last && !last.quoted && !last.isLinkLabel && /^[,;]+$/.test(last.raw)) {
        titleTokens = titleTokens.slice(0, -1);
      } else {
        break;
      }
    }
    const last = titleTokens[titleTokens.length - 1];
    if (last && !last.quoted && !last.isLinkLabel && /[,;]+$/.test(last.text)) {
      const stripped = last.text.replace(/[,;]+$/, "");
      if (stripped) {
        titleTokens = [...titleTokens.slice(0, -1), { ...last, text: stripped }];
      } else {
        titleTokens = titleTokens.slice(0, -1);
      }
    }
  }

  const rawCleanedTitle = titleTokens.map(renderToken).join(" ").trim();
  const cleanedTitle =
    rawCleanedTitle || (options.allowEmptyTitle ? "" : links[0] ? shortAddress(links[0].url) : "");
  const hasMetadata = Boolean(
    scheduledFor ||
      startTime ||
      dueAt ||
      estimatedMinutes !== undefined ||
      daySlot ||
      repeatRule ||
      priority ||
      spaceId ||
      waitingOn ||
      waitingNote ||
      labelIds.length > 0 ||
      links.length > 0,
  );
  // If stripping tokens leaves an empty title (e.g. "tomorrow ~30m"), treat the whole input as literal
  // title text with zero extracted metadata so CLI & Web stay 100% consistent (unless caller explicitly
  // allows metadata-only lines, such as overlaying tokens onto an item template).
  if (!cleanedTitle && !options.allowEmptyTitle) {
    return {
      title: trimmed,
      labelIds: [],
      labelNames: [],
      links: [],
      warnings: [],
      hasMetadata: false,
    };
  }
  return {
    title: cleanedTitle,
    scheduledFor,
    startTime,
    dueAt,
    dueDateKey,
    estimatedMinutes,
    daySlot,
    repeatRule,
    priority,
    spaceId,
    spaceName,
    labelIds,
    labelNames,
    links,
    waitingOn,
    waitingNote,
    warnings,
    hasMetadata,
  };
}
