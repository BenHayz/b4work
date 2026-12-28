import { shiftDateKey } from "./date.ts";
import type {
  DaySlot,
  ItemPriority,
  RepeatFrequency,
  RepeatRule,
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
    cliExample: "every week",
    cliMeaning: "that it comes back",
    shortExamples: ["every day", "every 2 weeks"],
    examples: [
      "every day",
      "every weekday",
      "every week",
      "every month",
      "every 3 days",
      "every 2 weeks",
    ],
    meaning: "How often it repeats",
    details:
      "Supports `day`, `weekday`, `week`, and `month`, or `every <N>` with `days`, `weekdays`, `weeks`, or `months` (1–365).",
  },
  {
    id: "estimate",
    cliExample: "~30m",
    cliMeaning: "how long it takes",
    shortExamples: ["~30m", "~2h"],
    examples: ["~30m", "~1h", "~1.5h", "~2h30m", "est:45m"],
    meaning: "How long it takes",
    details: "From 1 minute up to 8 hours (`~480m` or `~8h`).",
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

const REPEAT_UNIT_MAP: Record<string, RepeatFrequency> = {
  day: "daily",
  days: "daily",
  weekday: "weekdays",
  weekdays: "weekdays",
  week: "weekly",
  weeks: "weekly",
  month: "monthly",
  months: "monthly",
};

function isValidCalendarDateKey(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split("-").map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function nextWeekdayDateKey(todayKey: string, targetDow: number): string {
  const [y, m, d] = todayKey.split("-").map(Number);
  const dt = new Date(y ?? 2026, (m ?? 1) - 1, d ?? 1);
  const currentDow = dt.getDay();
  let delta = (targetDow - currentDow + 7) % 7;
  if (delta === 0) delta = 7;
  return shiftDateKey(todayKey, delta);
}

function parseEstimateToken(lower: string): number | undefined {
  // Strictly require `~` or `est:` prefix so prose like "Fix 2m timeout bug" or "1h outage" is never mangled
  const compound = /^(?:~|est:)(\d+)h(\d{1,2})m$/.exec(lower);
  if (compound) {
    const h = Number(compound[1]);
    const m = Number(compound[2]);
    if (m >= 1 && m <= 59) {
      const mins = h * 60 + m;
      if (Number.isInteger(mins) && mins >= 1 && mins <= 480) return mins;
    }
    return undefined;
  }

  const hoursOnly = /^(?:~|est:)(\d+(?:\.\d+)?)h$/.exec(lower);
  if (hoursOnly) {
    const h = Number(hoursOnly[1]);
    if (Number.isFinite(h) && h > 0) {
      const mins = Math.round(h * 60);
      if (Number.isInteger(mins) && mins >= 1 && mins <= 480) return mins;
    }
    return undefined;
  }

  const minsOnly = /^(?:~|est:)(\d{1,3})m$/.exec(lower);
  if (minsOnly) {
    const mins = Number(minsOnly[1]);
    if (Number.isInteger(mins) && mins >= 1 && mins <= 480) return mins;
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
    tokens.push({ raw, text: raw, quoted: false });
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

function trimTrailingSeparatorBeforeUrl(tokens: RawToken[]): void {
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (last && !last.quoted && !last.isLinkLabel && /^[-–—]+$/.test(last.raw)) {
      tokens.pop();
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
    const t1 = tokens[i + 1];
    const t2 = tokens[i + 2];
    if (
      t1 &&
      t2 &&
      !t1.quoted &&
      !t2.quoted &&
      /^\d+$/.test(t1.raw) &&
      REPEAT_UNIT_MAP[t2.raw.toLowerCase()]
    ) {
      return { length: 3 };
    }
    if (t1 && !t1.quoted && /^(?:day|weekday|week|month)$/i.test(t1.raw)) {
      return { length: 2 };
    }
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
    const needle = exactNameKey(rawTok.slice(1));
    if (
      normalizedSpaces.some(
        (s) => exactNameKey(s.slug) === needle || exactNameKey(s.name) === needle,
      )
    ) {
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
    /^~\d+(?:\.\d+)?(?:h(?:\d+(?:m(?:ins?)?)?)?|hrs?|hours?|m(?:ins?|inutes?)?)$/.test(lower);
  if (!isEstPrefix && !isTildeTime) return {};

  const compound = /^(?:~|est:)(\d+)h(\d{1,2})m$/.exec(lower);
  if (compound) {
    const h = Number(compound[1]);
    const m = Number(compound[2]);
    if (h === 0 && m === 0) {
      return { warning: { token: rawTok, reason: `${rawTok} must be at least 1m` } };
    }
    if (m >= 1 && m <= 59 && h * 60 + m > 480) {
      return { warning: { token: rawTok, reason: `${rawTok} is over the 8-hour limit` } };
    }
  }

  const hoursOnly = /^(?:~|est:)(\d+(?:\.\d+)?)h$/.exec(lower);
  if (hoursOnly) {
    const h = Number(hoursOnly[1]);
    if (Number.isFinite(h)) {
      const mins = Math.round(h * 60);
      if (mins < 1) {
        return { warning: { token: rawTok, reason: `${rawTok} must be at least 1m` } };
      }
      if (mins > 480) {
        return { warning: { token: rawTok, reason: `${rawTok} is over the 8-hour limit` } };
      }
    }
  }

  const minsOnly = /^(?:~|est:)(\d+)m$/.exec(lower);
  if (minsOnly) {
    const m = Number(minsOnly[1]);
    if (m === 0) {
      return { warning: { token: rawTok, reason: `${rawTok} must be at least 1m` } };
    }
    if (m > 480) {
      return { warning: { token: rawTok, reason: `${rawTok} is over the 8-hour limit` } };
    }
  }

  return {
    warning: {
      token: rawTok,
      reason: `${rawTok} wasn't understood as a time (try ~30m, ~1.5h, or ~2h30m)`,
    },
  };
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

/**
 * Lightweight zero-dependency natural-language quick-capture parser shared across Web and CLI.
 * Supports:
 * - Schedule: `today`, `tomorrow`, `next mon`..`next sun`, `+Nd`, `+Nw`
 * - Due date: `due:today`, `due:tomorrow`, `due:fri`, `due:+3d`, `due:+2w`, `due:YYYY-MM-DD`
 * - Effort estimate: `~30m`, `~1h`, `~1.5h`, `~2h30m`, `est:45m` (1..480m)
 * - Recurrence: `every day|weekday|week|month`, `every <N> days|weekdays|weeks|months`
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

  // Mark quoted tokens that prevented a multi-word schedule/repeat phrase across neighboring tokens
  for (let idx = 0; idx < rawTokens.length; idx += 1) {
    const tok = rawTokens[idx];
    if (!tok?.quoted) continue;
    const unquotedParts = splitWhitespaceTokens(tok.text);
    if (unquotedParts.length === 0) continue;
    const leftStart = Math.max(0, idx - 2);
    const left = rawTokens.slice(leftStart, idx);
    const right = rawTokens.slice(idx + 1, idx + 3);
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
        const t1 = rawTokens[i + 1];
        const t2 = rawTokens[i + 2];
        if (t1 && t2 && !t1.quoted && !t2.quoted && /^\d+$/.test(t1.raw)) {
          const frequency = REPEAT_UNIT_MAP[t2.raw.toLowerCase()];
          if (frequency) {
            const interval = Number(t1.raw);
            if (
              !t1.raw.startsWith("0") &&
              Number.isInteger(interval) &&
              interval >= 1 &&
              interval <= 365
            ) {
              if (!repeatRule) {
                repeatRule = { frequency, interval, from: "scheduled" };
                i += 2;
                continue;
              }
            } else {
              const phrase = `${tok.raw} ${t1.raw} ${t2.raw}`;
              addWarning({
                token: phrase,
                reason: `"${phrase}" is out of range (1–365)`,
              });
              afterMultiWord.push(tok, t1, t2);
              i += 2;
              continue;
            }
          }
        }

        if (t1 && !t1.quoted && /^(?:day|weekday|week|month)$/i.test(t1.raw)) {
          const frequency = REPEAT_UNIT_MAP[t1.raw.toLowerCase()];
          if (frequency && !repeatRule) {
            repeatRule = { frequency, interval: 1, from: "scheduled" };
            i += 1;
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
            i += 1;
            continue;
          }
        }
      }
    }

    afterMultiWord.push(tok);
  }

  const normalizedSpaces = spaces.map(unwrapSpace);

  // 2. First pass: extract URLs/links, dates, due, effort, priorities, waiting on, day slot, and #space
  const afterSpacePass: RawToken[] = [];
  const links: ParsedQuickLink[] = [];
  const seenLinkKeys = new Set<string>();
  let strippedBareUrlAtEnd = false;

  for (const tok of afterMultiWord) {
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
      strippedBareUrlAtEnd = true;
      continue;
    }

    const lower = tok.raw.toLowerCase();

    const estDiag = diagnoseEstimateToken(tok.raw, lower);
    if (estDiag.warning) {
      addWarning(estDiag.warning);
      afterSpacePass.push(tok);
      continue;
    }
    if (estDiag.minutes !== undefined && estimatedMinutes === undefined) {
      estimatedMinutes = estDiag.minutes;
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
      continue;
    }

    if (!scheduledFor && (lower === "today" || lower === "@today")) {
      scheduledFor = todayKey;
      continue;
    }
    if (!scheduledFor && (lower === "tomorrow" || lower === "tmrw" || lower === "@tomorrow")) {
      scheduledFor = shiftDateKey(todayKey, 1);
      continue;
    }

    if (/^\+\d+d$/.test(lower)) {
      const plusDays = /^\+([1-9]\d{0,2})d$/.exec(lower);
      const n = plusDays ? Number(plusDays[1]) : 0;
      if (plusDays && n >= 1 && n <= 365) {
        if (!scheduledFor) {
          scheduledFor = shiftDateKey(todayKey, n);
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
      continue;
    }
    if (!priority && (lower === "p2" || lower === "!high")) {
      priority = "high";
      continue;
    }
    if (!priority && (lower === "p3" || lower === "!med" || lower === "!medium")) {
      priority = "medium";
      continue;
    }
    if (!priority && (lower === "p4" || lower === "!low")) {
      priority = "low";
      continue;
    }

    if (!waitingOn && lower === "@me") {
      waitingOn = "me";
      continue;
    }
    if (!waitingOn && allowAgent && lower === "@agent") {
      waitingOn = "agent";
      continue;
    }
    if (!waitingOn && lower === "@other") {
      waitingOn = "other";
      continue;
    }

    if (!daySlot && (lower === "@morning" || lower === "@afternoon" || lower === "@evening")) {
      daySlot = lower.slice(1) as DaySlot;
      continue;
    }

    if (!spaceId && tok.raw.startsWith("#") && tok.raw.length > 1) {
      const needle = exactNameKey(tok.raw.slice(1));
      const matched = normalizedSpaces.find(
        (s) => exactNameKey(s.slug) === needle || exactNameKey(s.name) === needle,
      );
      if (matched) {
        spaceId = matched.id;
        spaceName = matched.name;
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
        continue;
      }
    }
    keptTokens.push(tok);
  }

  // Mark quoted tokens that protected a keyword/warning inside the quotes or a trailing "waiting for" phrase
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
      )
    ) {
      tok.protectsKeyword = true;
      continue;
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
        for (
          let w = Math.max(1, spanStart - 1);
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
            hasNonEmptyTitleBeforeIndex(virtual, w) &&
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

  // 4. Trailing unquoted "waiting for <person/detail>" (only when not already waiting on me/agent)
  let titleTokens = keptTokens;
  if (!waitingOn || waitingOn === "other") {
    for (let idx = keptTokens.length - 3; idx >= 1; idx -= 1) {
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
        if (candidateTitle && candidateNote) {
          waitingOn = "other";
          waitingNote = candidateNote;
          titleTokens = candidateTitleTokens;
        }
        break;
      }
    }
  }

  if (strippedBareUrlAtEnd) {
    trimTrailingSeparatorBeforeUrl(titleTokens);
  }

  const rawCleanedTitle = titleTokens.map(renderToken).join(" ").trim();
  const cleanedTitle = rawCleanedTitle || (links[0] ? shortAddress(links[0].url) : "");
  const hasMetadata = Boolean(
    scheduledFor ||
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
  // title text with zero extracted metadata so CLI & Web stay 100% consistent!
  if (!cleanedTitle) {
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
