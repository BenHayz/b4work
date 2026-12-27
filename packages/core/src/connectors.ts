import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { promisify } from "node:util";
import { cleanLine, cleanText, getLocalDateKey, shiftDateKey } from "@b4work/contracts";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import { B4WorkError } from "./errors.ts";
import { hasItemCoveringPrUrl, normalizePrUrl } from "./t3Sync.ts";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// RFC 5545 .ics Calendar Parser & Idempotent Sync
// ---------------------------------------------------------------------------

export interface ParsedIcsEvent {
  uid: string;
  recurrenceId?: string;
  recurrenceDateKey?: string;
  rrule?: string;
  exdates?: string[];
  summary: string;
  description: string;
  location: string;
  dateKey: string;
  startTimeLabel: string | null;
  allDay: boolean;
}

function unfoldIcsLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  const lines: string[] = [];
  for (const line of rawLines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

/** Single-pass RFC 5545 text unescape so `\\n` becomes literal `\n`, never a newline. */
function unescapeIcsText(val: string): string {
  return val
    .replace(/\\([\\nN,;])/g, (_match, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch))
    .trim();
}

/**
 * Convert a wall-clock date/time in an IANA TZID (e.g. `Asia/Tokyo`) to a UTC Date instance
 * using Node's built-in `Intl.DateTimeFormat` with 2-pass DST offset convergence.
 */
function zonedWallClockToDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  tzid: string,
): Date | null {
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone: tzid,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
    const computeOffset = (utcMs: number): number => {
      const parts = Object.fromEntries(
        dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
      );
      const tzHour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
      const tzAsUtc = Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        tzHour,
        Number(parts.minute),
        Number(parts.second),
      );
      return tzAsUtc - utcMs;
    };
    const pass1 = wallAsUtc - computeOffset(wallAsUtc);
    const pass2 = wallAsUtc - computeOffset(pass1);
    return new Date(pass2);
  } catch {
    return null;
  }
}

function parseIcsDate(
  rawVal: string,
  tzid?: string,
): { dateKey: string; startTimeLabel: string | null; allDay: boolean } | null {
  const val = rawVal.trim();
  // All-day: YYYYMMDD
  const dateOnly = val.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    return {
      dateKey: `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`,
      startTimeLabel: null,
      allDay: true,
    };
  }
  // Timestamp: YYYYMMDDTHHMMSS or YYYYMMDDTHHMMSSZ
  const dateTime = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!dateTime) return null;

  const year = Number(dateTime[1]);
  const month = Number(dateTime[2]);
  const day = Number(dateTime[3]);
  const hour = Number(dateTime[4]);
  const minute = Number(dateTime[5]);
  const second = Number(dateTime[6]);
  const isUtc = dateTime[7] === "Z";

  let dt: Date;
  if (isUtc) {
    dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  } else if (tzid) {
    dt =
      zonedWallClockToDate(year, month, day, hour, minute, second, tzid) ??
      new Date(year, month - 1, day, hour, minute, second);
  } else {
    dt = new Date(year, month - 1, day, hour, minute, second);
  }

  const dateKey = getLocalDateKey(dt);
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return {
    dateKey,
    startTimeLabel: `${hh}:${mm}`,
    allDay: false,
  };
}

interface ParsedIcsCalendar {
  events: ParsedIcsEvent[];
  cancelledOverridesByUid: Map<string, Set<string>>;
}

function parseIcsCalendar(icsText: string): ParsedIcsCalendar {
  const lines = unfoldIcsLines(icsText);
  const events: ParsedIcsEvent[] = [];
  const cancelledOverridesByUid = new Map<string, Set<string>>();

  // Track nested components (e.g. VALARM inside VEVENT) so child blocks never clobber VEVENT fields!
  const componentStack: string[] = [];
  let uid = "";
  let recurrenceId = "";
  let recurrenceTzid: string | undefined;
  let rrule = "";
  let exdates: string[] = [];
  let summary = "";
  let description = "";
  let location = "";
  let dtstartRaw = "";
  let dtstartTzid: string | undefined;
  let status = "";

  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper.startsWith("BEGIN:")) {
      const comp = upper.slice(6).trim();
      componentStack.push(comp);
      if (comp === "VEVENT" && componentStack.length <= 2) {
        uid = "";
        recurrenceId = "";
        recurrenceTzid = undefined;
        rrule = "";
        exdates = [];
        summary = "";
        description = "";
        location = "";
        dtstartRaw = "";
        dtstartTzid = undefined;
        status = "";
      }
      continue;
    }
    if (upper.startsWith("END:")) {
      const comp = upper.slice(4).trim();
      const top = componentStack[componentStack.length - 1];
      if (comp === "VEVENT" && top === "VEVENT") {
        const recDate = recurrenceId ? parseIcsDate(recurrenceId, recurrenceTzid) : null;
        if (status.toUpperCase() === "CANCELLED") {
          // Record cancelled RECURRENCE-ID dates BEFORE discarding so master RRULE skips them!
          if (uid && recDate) {
            const set = cancelledOverridesByUid.get(uid) ?? new Set<string>();
            set.add(recDate.dateKey);
            cancelledOverridesByUid.set(uid, set);
          }
        } else {
          const parsedDate = parseIcsDate(dtstartRaw, dtstartTzid);
          if (parsedDate && summary) {
            events.push({
              uid: uid || `${parsedDate.dateKey}-${summary.slice(0, 32)}`,
              ...(recurrenceId ? { recurrenceId } : {}),
              ...(recDate ? { recurrenceDateKey: recDate.dateKey } : {}),
              ...(rrule ? { rrule } : {}),
              ...(exdates.length > 0 ? { exdates } : {}),
              summary,
              description,
              location,
              dateKey: parsedDate.dateKey,
              startTimeLabel: parsedDate.startTimeLabel,
              allDay: parsedDate.allDay,
            });
          }
        }
      }
      if (top === comp) {
        componentStack.pop();
      }
      continue;
    }

    // Only read properties directly inside VEVENT (skip nested VALARM, etc.)
    if (componentStack[componentStack.length - 1] !== "VEVENT") continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const rawPropPart = line.slice(0, colonIdx);
    const paramParts = rawPropPart.split(";");
    const propName = (paramParts[0] ?? "").toUpperCase();
    const value = line.slice(colonIdx + 1);

    switch (propName) {
      case "UID":
        uid = cleanLine(value);
        break;
      case "RECURRENCE-ID": {
        recurrenceId = value.trim();
        const tzParam = paramParts.slice(1).find((p) => p.toUpperCase().startsWith("TZID="));
        recurrenceTzid = tzParam ? tzParam.slice(5).replace(/^"|"$/g, "").trim() : undefined;
        break;
      }
      case "RRULE":
        rrule = value.trim();
        break;
      case "EXDATE": {
        const tzParam = paramParts.slice(1).find((p) => p.toUpperCase().startsWith("TZID="));
        const exTzid = tzParam ? tzParam.slice(5).replace(/^"|"$/g, "").trim() : undefined;
        for (const token of value.split(",")) {
          const parsedEx = parseIcsDate(token.trim(), exTzid);
          if (parsedEx) exdates.push(parsedEx.dateKey);
        }
        break;
      }
      case "SUMMARY":
        summary = cleanLine(unescapeIcsText(value));
        break;
      case "DESCRIPTION":
        description = cleanText(unescapeIcsText(value)).trim();
        break;
      case "LOCATION":
        location = cleanLine(unescapeIcsText(value));
        break;
      case "DTSTART": {
        dtstartRaw = value.trim();
        const tzParam = paramParts.slice(1).find((p) => p.toUpperCase().startsWith("TZID="));
        dtstartTzid = tzParam ? tzParam.slice(5).replace(/^"|"$/g, "").trim() : undefined;
        break;
      }
      case "STATUS":
        status = value.trim();
        break;
    }
  }

  return { events, cancelledOverridesByUid };
}

export function parseIcsEvents(icsText: string): ParsedIcsEvent[] {
  return parseIcsCalendar(icsText).events;
}

const ICS_DAY_TO_JS: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

function dateKeyDayOfWeek(dateKey: string): number {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(y ?? 2026, (m ?? 1) - 1, d ?? 1).getDay();
}

const SUPPORTED_RRULE_KEYS = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "BYDAY",
  "BYMONTHDAY",
  "WKST",
]);

function diffDaysSimple(fromDateKey: string, toDateKey: string): number {
  const [y1, m1, d1] = fromDateKey.split("-").map(Number);
  const [y2, m2, d2] = toDateKey.split("-").map(Number);
  const t1 = Date.UTC(y1 ?? 2026, (m1 ?? 1) - 1, d1 ?? 1);
  const t2 = Date.UTC(y2 ?? 2026, (m2 ?? 1) - 1, d2 ?? 1);
  return Math.round((t2 - t1) / 86_400_000);
}

function formatYmd(year: number, month1: number, day: number): string {
  return `${year}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Resolve all matching dates inside a specific (year, month1) for MONTHLY BYDAY tokens (e.g. `2TU`, `-1FR`, `MO`). */
function resolveMonthlyByDayDates(
  year: number,
  month1: number,
  tokens: readonly string[],
): string[] | null {
  const lastDay = new Date(year, month1, 0).getDate();
  const out = new Set<string>();
  for (const rawTok of tokens) {
    const m = rawTok.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
    if (!m) return null;
    const ord = m[1] ? Number(m[1]) : null;
    const dow = ICS_DAY_TO_JS[m[2] as string];
    if (dow === undefined || ord === 0) return null;

    const matchingDays: number[] = [];
    for (let d = 1; d <= lastDay; d += 1) {
      if (new Date(year, month1 - 1, d).getDay() === dow) {
        matchingDays.push(d);
      }
    }
    if (ord === null) {
      for (const d of matchingDays) out.add(formatYmd(year, month1, d));
    } else if (ord > 0) {
      const picked = matchingDays[ord - 1];
      if (picked !== undefined) out.add(formatYmd(year, month1, picked));
    } else {
      const picked = matchingDays[matchingDays.length + ord];
      if (picked !== undefined) out.add(formatYmd(year, month1, picked));
    }
  }
  return Array.from(out).sort();
}

/** Resolve all matching dates inside a specific (year, month1) for MONTHLY BYMONTHDAY tokens (supports negative e.g. `-1`). */
function resolveMonthlyByMonthDayDates(
  year: number,
  month1: number,
  tokens: readonly string[],
): string[] | null {
  const lastDay = new Date(year, month1, 0).getDate();
  const out = new Set<string>();
  for (const rawTok of tokens) {
    const num = Number(rawTok);
    if (!Number.isInteger(num) || num === 0 || num < -31 || num > 31) return null;
    const resolvedDay = num > 0 ? num : lastDay + 1 + num;
    if (resolvedDay >= 1 && resolvedDay <= lastDay) {
      out.add(formatYmd(year, month1, resolvedDay));
    }
  }
  return Array.from(out).sort();
}

export interface ExpandedIcsOccurrence extends ParsedIcsEvent {
  fromRrule: boolean;
}

/**
 * Expand RFC 5545 `RRULE` (`DAILY`, `WEEKLY`, `MONTHLY` + `INTERVAL`, `COUNT`, `UNTIL`,
 * `BYDAY` including ordinals, positive/negative `BYMONTHDAY`, `EXDATE`) strictly within `[fromKey, toKey]`.
 * Falls back safely to `DTSTART`-only if an unsupported RRULE modifier is present rather than guessing dates.
 */
export function expandIcsEventOccurrences(
  ev: ParsedIcsEvent,
  fromKey: string,
  toKey: string,
  suppressedDateKeys?: ReadonlySet<string>,
): ExpandedIcsOccurrence[] {
  const fallbackDtstart = (): ExpandedIcsOccurrence[] => {
    const excluded = new Set<string>([...(ev.exdates ?? []), ...(suppressedDateKeys ?? [])]);
    if (ev.dateKey >= fromKey && ev.dateKey <= toKey && !excluded.has(ev.dateKey)) {
      return [{ ...ev, fromRrule: false }];
    }
    return [];
  };

  if (!ev.rrule) {
    return fallbackDtstart();
  }

  const ruleMap = new Map<string, string>();
  for (const part of ev.rrule.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim().toUpperCase();
    const v = part
      .slice(eq + 1)
      .trim()
      .toUpperCase();
    if (!SUPPORTED_RRULE_KEYS.has(k)) {
      return fallbackDtstart();
    }
    ruleMap.set(k, v);
  }

  const freq = ruleMap.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY") {
    return fallbackDtstart();
  }

  const rawInterval = ruleMap.get("INTERVAL");
  let interval = 1;
  if (rawInterval !== undefined) {
    const parsedInt = Number(rawInterval);
    if (!Number.isInteger(parsedInt) || parsedInt < 1 || parsedInt > 10_000) {
      return fallbackDtstart();
    }
    interval = parsedInt;
  }
  const rawWkst = ruleMap.get("WKST");
  let wkst = 1; // RFC 5545 default WKST is MO (Monday = 1)
  if (rawWkst !== undefined) {
    const parsedWkst = ICS_DAY_TO_JS[rawWkst];
    if (parsedWkst === undefined) return fallbackDtstart();
    wkst = parsedWkst;
  }
  const rawCount = ruleMap.get("COUNT");
  const hasCount = Boolean(rawCount);
  const maxCount = rawCount ? Math.max(1, Number(rawCount) || 1) : Number.POSITIVE_INFINITY;
  const rawUntil = ruleMap.get("UNTIL");
  const parsedUntil = rawUntil ? parseIcsDate(rawUntil) : null;
  const upperBound = parsedUntil && parsedUntil.dateKey < toKey ? parsedUntil.dateKey : toKey;

  const excluded = new Set<string>([...(ev.exdates ?? []), ...(suppressedDateKeys ?? [])]);
  const results: ExpandedIcsOccurrence[] = [];
  const MAX_WINDOW_RESULTS = 60;
  const MAX_STEPS = 4000;

  let totalGenerated = 0;

  if (freq === "DAILY") {
    if (ruleMap.has("BYMONTHDAY")) return fallbackDtstart();
    const byDayRaw = ruleMap.get("BYDAY");
    let allowedDows: Set<number> | null = null;
    if (byDayRaw) {
      const parsedDows = new Set<number>();
      for (const tok of byDayRaw.split(",")) {
        const dow = ICS_DAY_TO_JS[tok];
        if (dow === undefined) return fallbackDtstart();
        parsedDows.add(dow);
      }
      allowedDows = parsedDows;
    }

    let cursor = ev.dateKey;
    // Fast-forward old unbounded DAILY series straight to the sync window so >5yr series never hit MAX_STEPS!
    if (!hasCount && cursor < fromKey) {
      const gapDays = diffDaysSimple(cursor, fromKey);
      const jumpSteps = Math.floor(gapDays / interval);
      if (jumpSteps > 0) {
        cursor = shiftDateKey(cursor, jumpSteps * interval);
      }
    }

    for (let step = 0; step < MAX_STEPS && cursor <= upperBound; step += 1) {
      if (!allowedDows || allowedDows.has(dateKeyDayOfWeek(cursor))) {
        totalGenerated += 1;
        if (totalGenerated > maxCount) break;
        if (cursor >= fromKey && !excluded.has(cursor)) {
          results.push({ ...ev, dateKey: cursor, fromRrule: true });
          if (results.length >= MAX_WINDOW_RESULTS) break;
        }
      }
      cursor = shiftDateKey(cursor, interval);
    }
  } else if (freq === "WEEKLY") {
    if (ruleMap.has("BYMONTHDAY")) return fallbackDtstart();
    const offsetFromWkst = (dow: number): number => (dow - wkst + 7) % 7;
    const byDayRaw = ruleMap.get("BYDAY");
    let sortedOffsets: number[];
    if (byDayRaw) {
      const parsedOffsets: number[] = [];
      for (const tok of byDayRaw.split(",")) {
        const dow = ICS_DAY_TO_JS[tok];
        if (dow === undefined) return fallbackDtstart();
        parsedOffsets.push(offsetFromWkst(dow));
      }
      sortedOffsets = Array.from(new Set(parsedOffsets)).sort((a, b) => a - b);
    } else {
      sortedOffsets = [offsetFromWkst(dateKeyDayOfWeek(ev.dateKey))];
    }

    const startDow = dateKeyDayOfWeek(ev.dateKey);
    let weekStart = shiftDateKey(ev.dateKey, -offsetFromWkst(startDow));
    // Fast-forward old unbounded WEEKLY series to just before `fromKey`
    if (!hasCount && shiftDateKey(weekStart, 6) < fromKey) {
      const gapDays = diffDaysSimple(weekStart, fromKey);
      const jumpWeeks = Math.floor(gapDays / (7 * interval));
      if (jumpWeeks > 0) {
        weekStart = shiftDateKey(weekStart, jumpWeeks * 7 * interval);
      }
    }

    for (let step = 0; step < MAX_STEPS && weekStart <= upperBound; step += 1) {
      for (const offset of sortedOffsets) {
        const occ = shiftDateKey(weekStart, offset);
        if (occ < ev.dateKey) continue;
        if (occ > upperBound) break;
        totalGenerated += 1;
        if (totalGenerated > maxCount) break;
        if (occ >= fromKey && !excluded.has(occ)) {
          results.push({ ...ev, dateKey: occ, fromRrule: true });
          if (results.length >= MAX_WINDOW_RESULTS) break;
        }
      }
      if (totalGenerated > maxCount || results.length >= MAX_WINDOW_RESULTS) break;
      weekStart = shiftDateKey(weekStart, 7 * interval);
    }
  } else if (freq === "MONTHLY") {
    const byDayRaw = ruleMap.get("BYDAY");
    const byMonthDayRaw = ruleMap.get("BYMONTHDAY");
    if (byDayRaw && byMonthDayRaw) return fallbackDtstart();

    const [startY, startM, startD] = ev.dateKey.split("-").map(Number);
    const startYear = startY ?? 2026;
    const startMonth0 = (startM ?? 1) - 1;
    const origDay = startD ?? 1;

    let step = 0;
    if (!hasCount && ev.dateKey < fromKey) {
      const [fromY, fromM] = fromKey.split("-").map(Number);
      const monthGap = ((fromY ?? startYear) - startYear) * 12 + ((fromM ?? 1) - 1 - startMonth0);
      const jump = Math.floor(monthGap / interval);
      if (jump > 0) step = jump;
    }

    for (let iter = 0; iter < MAX_STEPS; iter += 1, step += 1) {
      const totalMonths = startYear * 12 + startMonth0 + step * interval;
      const curY = Math.floor(totalMonths / 12);
      const curM1 = (((totalMonths % 12) + 12) % 12) + 1;
      const monthStartKey = formatYmd(curY, curM1, 1);
      if (monthStartKey > upperBound) break;

      let monthDates: string[] | null;
      if (byDayRaw) {
        monthDates = resolveMonthlyByDayDates(curY, curM1, byDayRaw.split(","));
      } else if (byMonthDayRaw) {
        monthDates = resolveMonthlyByMonthDayDates(curY, curM1, byMonthDayRaw.split(","));
      } else {
        // Per RFC 5545 §3.3.10, MONTHLY without BYDAY/BYMONTHDAY skips months lacking DTSTART's day (e.g. Jan 31 skips Feb/Apr)
        const lastDay = new Date(curY, curM1, 0).getDate();
        monthDates = origDay <= lastDay ? [formatYmd(curY, curM1, origDay)] : [];
      }
      if (!monthDates) return fallbackDtstart();

      for (const occ of monthDates) {
        if (occ < ev.dateKey) continue;
        if (occ > upperBound) break;
        totalGenerated += 1;
        if (totalGenerated > maxCount) break;
        if (occ >= fromKey && !excluded.has(occ)) {
          results.push({ ...ev, dateKey: occ, fromRrule: true });
          if (results.length >= MAX_WINDOW_RESULTS) break;
        }
      }
      if (totalGenerated > maxCount || results.length >= MAX_WINDOW_RESULTS) break;
    }
  }

  return results;
}

export interface ConnectorSyncResult {
  connector: "ics" | "github";
  created: number;
  updated: number;
  skipped: number;
  totalProcessed: number;
  batchId: string | null;
  /** External items skipped because their B4Work item was deleted and is in Trash. */
  inTrash?: number;
  /** True when the PR search hit the per-sync limit and more items may exist on GitHub. */
  truncatedPrs?: boolean;
  /** True when the issue search hit the per-sync limit and more items may exist on GitHub. */
  truncatedIssues?: boolean;
}

export function syncIcsToCore(
  core: B4WorkCore,
  input: {
    icsText?: string;
    filePath?: string;
    spaceId?: string | null;
    fromDateKey?: string;
    toDateKey?: string;
  },
  options: MutationOptions = {},
): ConnectorSyncResult {
  let rawText = input.icsText;
  if (!rawText && input.filePath) {
    if (extname(input.filePath).toLowerCase() !== ".ics") {
      throw new B4WorkError("VALIDATION", "Calendar file path must have a .ics extension");
    }
    if (!existsSync(input.filePath)) {
      throw new B4WorkError("NOT_FOUND", `ICS file not found: ${input.filePath}`);
    }
    const st = lstatSync(input.filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 5 * 1024 * 1024) {
      throw new B4WorkError("VALIDATION", "ICS file must be a regular non-symlink file under 5 MB");
    }
    rawText = readFileSync(input.filePath, "utf8");
  }
  if (rawText && rawText.length > 5 * 1024 * 1024) {
    throw new B4WorkError("VALIDATION", "ICS payload exceeds 5 MB limit");
  }
  if (!rawText?.trim()) {
    throw new B4WorkError("VALIDATION", "Provide either icsText or a valid filePath");
  }

  const today = core.todayDateKey();
  const fromKey = input.fromDateKey ?? shiftDateKey(today, -1);
  const toKey = input.toDateKey ?? shiftDateKey(today, 30);

  const { events: rawEvents, cancelledOverridesByUid } = parseIcsCalendar(rawText);

  // Collect both active AND cancelled RECURRENCE-ID override dates per UID so master RRULE skips them
  const overrideDatesByUid = new Map<string, Set<string>>();
  for (const [uidKey, dates] of cancelledOverridesByUid.entries()) {
    overrideDatesByUid.set(uidKey, new Set(dates));
  }
  for (const ev of rawEvents) {
    if (ev.recurrenceDateKey) {
      const set = overrideDatesByUid.get(ev.uid) ?? new Set<string>();
      set.add(ev.recurrenceDateKey);
      overrideDatesByUid.set(ev.uid, set);
    }
  }

  const parsed = rawEvents.flatMap((ev) =>
    expandIcsEventOccurrences(
      ev,
      fromKey,
      toKey,
      ev.rrule ? overrideDatesByUid.get(ev.uid) : undefined,
    ),
  );

  let created = 0;
  let updated = 0;
  let skipped = 0;

  const batchId = options.batchId ?? randomUUID();
  const senseOptions: MutationOptions = {
    ...options,
    batchId,
    actor: options.actor ?? { type: "system", id: "ics-sense" },
  };

  core.runInTransaction(() => {
    // 1. Soft-delete any previously synced active occurrences explicitly cancelled in this calendar feed!
    for (const [uid, cancelledDates] of cancelledOverridesByUid.entries()) {
      for (const dateKey of cancelledDates) {
        const extRef = `ics:${uid}:${dateKey}`.slice(0, 250);
        if (core.cancelExternalItem("sense", extRef, senseOptions)) {
          updated += 1;
        }
      }
    }

    // 2. If a RECURRENCE-ID override moved an already-synced occurrence OUTSIDE [fromKey, toKey],
    //    update the synced item in place ONLY when the override date actually changed compared to
    //    our last synced snapshot. Never delete an item just because an unchanged historical override
    //    aged behind `fromKey` (which would wipe user notes, reschedules, and subtasks!).
    for (const ev of rawEvents) {
      if (!ev.recurrenceId) continue;
      if (ev.dateKey >= fromKey && ev.dateKey <= toKey) continue;
      const extRef = `ics:${ev.uid}:${ev.recurrenceDateKey ?? ev.recurrenceId}`.slice(0, 250);
      const existing = core.getActiveExternalItem("sense", extRef);
      if (!existing) continue;
      const prevSyncedDate = (
        existing.meta?._syncedSnapshot as { scheduledFor?: string | null } | undefined
      )?.scheduledFor;
      if (prevSyncedDate === ev.dateKey) continue;

      const title = ev.startTimeLabel ? `${ev.startTimeLabel} ${ev.summary}` : ev.summary;
      const descParts: string[] = [];
      if (ev.location) descParts.push(`Location: ${ev.location}`);
      if (ev.description) descParts.push(ev.description);
      const outcome = core.upsertExternalItem(
        {
          source: "sense",
          externalRef: extRef,
          spaceId: input.spaceId ?? null,
          type: "task",
          title: title.slice(0, 240),
          description: descParts.join("\n\n"),
          scheduledFor: ev.dateKey,
          meta: {
            connector: "ics",
            uid: ev.uid,
            startTime: ev.startTimeLabel,
            location: ev.location || null,
            allDay: ev.allDay,
          },
        },
        senseOptions,
      );
      if (outcome.action === "updated") updated += 1;
    }

    for (const ev of parsed) {
      // - RECURRENCE-ID override: keyed by `recurrenceDateKey ?? recurrenceId` (matching the master's
      //   `ics:${uid}:${dateKey}` key so moving an already-synced occurrence updates it in place!)
      // - RRULE occurrence: keyed by `ics:${uid}:${dateKey}`
      // - Non-recurring single event: UID-only so reschedules update in place!
      const extRef = (
        ev.recurrenceId
          ? `ics:${ev.uid}:${ev.recurrenceDateKey ?? ev.recurrenceId}`
          : ev.fromRrule
            ? `ics:${ev.uid}:${ev.dateKey}`
            : `ics:${ev.uid}`
      ).slice(0, 250);
      const title = ev.startTimeLabel ? `${ev.startTimeLabel} ${ev.summary}` : ev.summary;
      const descParts: string[] = [];
      if (ev.location) descParts.push(`Location: ${ev.location}`);
      if (ev.description) descParts.push(ev.description);
      const description = descParts.join("\n\n");

      const outcome = core.upsertExternalItem(
        {
          source: "sense",
          externalRef: extRef,
          spaceId: input.spaceId ?? null,
          type: "task",
          title: title.slice(0, 240),
          description,
          scheduledFor: ev.dateKey,
          meta: {
            connector: "ics",
            uid: ev.uid,
            startTime: ev.startTimeLabel,
            location: ev.location || null,
            allDay: ev.allDay,
          },
        },
        senseOptions,
      );

      if (outcome.action === "created") created += 1;
      else if (outcome.action === "updated") updated += 1;
      else skipped += 1;
    }
  });

  return {
    connector: "ics",
    created,
    updated,
    skipped,
    totalProcessed: parsed.length,
    batchId: created + updated > 0 ? batchId : null,
  };
}

// ---------------------------------------------------------------------------
// GitHub CLI (`gh`) Read-Only Sense (PR review requests + assigned issues)
// ---------------------------------------------------------------------------

export interface GithubSearchEntry {
  number: number;
  title: string;
  url: string;
  repository?: { nameWithOwner?: string };
}

export type GithubQueryRunner = (args: string[], signal?: AbortSignal) => Promise<string>;

async function defaultGhRunner(args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync("gh", args, { timeout: 15_000, signal });
  return stdout;
}

export async function checkGithubCliStatus(): Promise<{
  available: boolean;
  authenticated: boolean;
  detail: string;
}> {
  try {
    await execFileAsync("gh", ["auth", "status"], { timeout: 5_000 });
    return { available: true, authenticated: true, detail: "GitHub CLI authenticated" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const missing = msg.includes("ENOENT");
    return {
      available: !missing,
      authenticated: false,
      detail: missing ? "gh CLI not installed" : "gh CLI not logged in",
    };
  }
}

const GH_SEARCH_LIMIT = 25;

/** Turns raw `gh` CLI errors into calm, plain-language messages with no command line or stderr dumps. */
export function formatGithubSyncError(err: unknown): string {
  const errObj =
    err && typeof err === "object"
      ? (err as { code?: unknown; stderr?: unknown; killed?: unknown; message?: unknown })
      : null;
  const code = typeof errObj?.code === "string" ? errObj.code : "";
  const raw = [
    err instanceof Error ? err.message : String(err),
    typeof errObj?.stderr === "string" ? errObj.stderr : "",
  ]
    .filter(Boolean)
    .join("\n");

  if (code === "ENOENT" || /\bENOENT\b|command not found|not recognized/i.test(raw)) {
    return "The GitHub command line tool isn't installed.";
  }
  if (
    /gh auth login|not logged in|authentication required|HTTP 401|bad credentials|GH_TOKEN|not authenticated/i.test(
      raw,
    )
  ) {
    return "The GitHub command line tool isn't signed in. Run gh auth login in a terminal.";
  }
  if (/rate limit|HTTP 429|too many requests|secondary rate limit/i.test(raw)) {
    return "GitHub asked B4Work to slow down (too many requests). B4Work tries again in 15 minutes.";
  }
  if (
    errObj?.killed === true ||
    /error connecting|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network|timed?\s*out|could not resolve|socket hang up/i.test(
      raw,
    )
  ) {
    return "GitHub can't be reached. B4Work tries again in 15 minutes.";
  }
  if (
    err instanceof SyntaxError ||
    /Unexpected non-array|Unexpected token|Unexpected end of JSON|not valid JSON|JSON\.parse/i.test(
      raw,
    )
  ) {
    return "B4Work couldn't read GitHub's answer. B4Work tries again in 15 minutes.";
  }
  return "Couldn't sync with GitHub. B4Work tries again in 15 minutes.";
}

export async function syncGithubToCore(
  core: B4WorkCore,
  input: {
    spaceId?: string | null;
    runner?: GithubQueryRunner;
    signal?: AbortSignal;
  } = {},
  options: MutationOptions = {},
): Promise<ConnectorSyncResult> {
  const run = input.runner ?? defaultGhRunner;

  let reviewPrs: GithubSearchEntry[] = [];
  let assignedIssues: GithubSearchEntry[] = [];

  try {
    const [prsRaw, issuesRaw] = await Promise.all([
      run(
        [
          "search",
          "prs",
          "--review-requested=@me",
          "--state=open",
          `--limit=${GH_SEARCH_LIMIT}`,
          "--json",
          "number,title,url,repository",
        ],
        input.signal,
      ),
      run(
        [
          "search",
          "issues",
          "--assignee=@me",
          "--state=open",
          `--limit=${GH_SEARCH_LIMIT}`,
          "--json",
          "number,title,url,repository",
        ],
        input.signal,
      ),
    ]);
    const parsedPrs = JSON.parse(prsRaw);
    const parsedIssues = JSON.parse(issuesRaw);
    if (!Array.isArray(parsedPrs) || !Array.isArray(parsedIssues)) {
      throw new Error("Unexpected non-array response from gh search");
    }
    reviewPrs = parsedPrs as GithubSearchEntry[];
    assignedIssues = parsedIssues as GithubSearchEntry[];
  } catch (err) {
    if (input.signal?.aborted) {
      throw new B4WorkError("CONFLICT", "GitHub sync aborted during shutdown");
    }
    throw new B4WorkError("VALIDATION", formatGithubSyncError(err));
  }

  if (input.signal?.aborted) {
    throw new B4WorkError("CONFLICT", "GitHub sync aborted during shutdown");
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;
  let inTrash = 0;

  const batchId = options.batchId ?? randomUUID();
  const senseOptions: MutationOptions = {
    ...options,
    batchId,
    actor: options.actor ?? { type: "system", id: "github-sense" },
  };

  const GH_AUTO_COMPLETED_STATE_KEY = "gh_auto_completed_refs";
  const GH_ABSENT_COMPLETED_STATE_KEY = "gh_absent_completed_refs";
  const seenPrRefs = new Set<string>();
  const seenIssueRefs = new Set<string>();

  core.runInTransaction(() => {
    const autoCompletedMap = {
      ...core.getAppStateJson<Record<string, string>>(GH_AUTO_COMPLETED_STATE_KEY, {}),
    };
    const absentCompletedMap = {
      ...core.getAppStateJson<Record<string, string>>(GH_ABSENT_COMPLETED_STATE_KEY, {}),
    };
    let autoCompletedDirty = false;
    let absentCompletedDirty = false;

    const spaceCanceledStatusIds = new Map<string, Set<string>>();
    const getCanceledIds = (spaceId: string): Set<string> => {
      let set = spaceCanceledStatusIds.get(spaceId);
      if (!set) {
        const statuses = core.listStatuses(spaceId);
        set = new Set(statuses.filter((s) => s.group === "canceled").map((s) => s.id));
        spaceCanceledStatusIds.set(spaceId, set);
      }
      return set;
    };

    const maybeReopenReturned = (
      extRef: string,
      reopenPatch: { waitingOn?: "me" | null; waitingNote?: string | null },
    ): boolean => {
      if (extRef in autoCompletedMap) {
        delete autoCompletedMap[extRef];
        autoCompletedDirty = true;
      }
      const wasAbsentWhileCompleted = extRef in absentCompletedMap;
      if (wasAbsentWhileCompleted) {
        delete absentCompletedMap[extRef];
        absentCompletedDirty = true;
      }
      const existing = core.findExternalItemByRef("sense", extRef);
      if (
        existing &&
        existing.completedAt !== null &&
        existing.archivedAt === null &&
        (existing.spaceId === null || core.getSpace(existing.spaceId) !== null) &&
        !(
          existing.spaceId &&
          existing.statusId &&
          getCanceledIds(existing.spaceId).has(existing.statusId)
        ) &&
        (existing.meta._ghAutoCompletedAt || wasAbsentWhileCompleted)
      ) {
        const { _ghAutoCompletedAt: _cleared, ...nextMeta } = existing.meta;
        core.updateItem(
          existing.id,
          {
            completedAt: null,
            ...reopenPatch,
            meta: nextMeta,
          },
          senseOptions,
        );
        return true;
      }
      return false;
    };

    for (const pr of reviewPrs) {
      const repo = cleanLine(pr.repository?.nameWithOwner ?? "github") || "github";
      const prTitle = cleanLine(pr.title ?? "");
      const prUrl = cleanLine(pr.url ?? "");
      const extRef = `gh:pr:${repo}#${pr.number}`.slice(0, 250);
      seenPrRefs.add(extRef);
      const normPrUrl = normalizePrUrl(prUrl);
      if (normPrUrl && hasItemCoveringPrUrl(core, normPrUrl, extRef)) {
        skipped += 1;
        continue;
      }
      const waitingNote = cleanLine(`GitHub review requested in ${repo}`);
      const reopened = maybeReopenReturned(extRef, {
        waitingOn: "me",
        waitingNote,
      });
      const outcome = core.upsertExternalItem(
        {
          source: "sense",
          externalRef: extRef,
          spaceId: input.spaceId ?? null,
          type: "task",
          title: cleanLine(`Review PR #${pr.number}: ${prTitle}`).slice(0, 240),
          waitingOn: "me",
          waitingNote,
          agentRef: prUrl,
          meta: { connector: "github", kind: "pr_review", repo, number: pr.number, url: prUrl },
        },
        senseOptions,
      );
      if (outcome.action === "created") created += 1;
      else if (reopened || outcome.action === "updated") updated += 1;
      else {
        skipped += 1;
        if (outcome.item.deletedAt !== null) inTrash += 1;
      }
    }

    for (const issue of assignedIssues) {
      const repo = cleanLine(issue.repository?.nameWithOwner ?? "github") || "github";
      const issueTitle = cleanLine(issue.title ?? "");
      const issueUrl = cleanLine(issue.url ?? "");
      const extRef = `gh:issue:${repo}#${issue.number}`.slice(0, 250);
      seenIssueRefs.add(extRef);
      const reopened = maybeReopenReturned(extRef, {});
      const outcome = core.upsertExternalItem(
        {
          source: "sense",
          externalRef: extRef,
          spaceId: input.spaceId ?? null,
          type: input.spaceId ? "task" : "intake",
          title: cleanLine(`Issue #${issue.number}: ${issueTitle}`).slice(0, 240),
          agentRef: issueUrl,
          meta: { connector: "github", kind: "issue", repo, number: issue.number, url: issueUrl },
        },
        senseOptions,
      );
      if (outcome.action === "created") created += 1;
      else if (reopened || outcome.action === "updated") updated += 1;
      else {
        skipped += 1;
        if (outcome.item.deletedAt !== null) inTrash += 1;
      }
    }

    // Reconcile stale GitHub items whose PR review or issue assignment disappeared from open results.
    // Only auto-complete when the corresponding `--limit=25` query was NOT truncated (< 25 results),
    // and never re-complete an item the human explicitly reopened or Undid (tracked in app_state outside Undo).
    const canReconcilePrs = reviewPrs.length < GH_SEARCH_LIMIT;
    const canReconcileIssues = assignedIssues.length < GH_SEARCH_LIMIT;
    const nowIso = core.nowIso();
    if (canReconcilePrs || canReconcileIssues) {
      const existingActive = core.listActiveExternalItemsByPrefix("sense", "gh:");
      for (const item of existingActive) {
        if (!item.externalRef) continue;
        if (item.meta._ghAutoCompletedAt || item.externalRef in autoCompletedMap) continue;
        if (item.spaceId && item.statusId && getCanceledIds(item.spaceId).has(item.statusId)) {
          continue;
        }
        const isStalePr =
          canReconcilePrs &&
          item.externalRef.startsWith("gh:pr:") &&
          !seenPrRefs.has(item.externalRef);
        const isStaleIssue =
          canReconcileIssues &&
          item.externalRef.startsWith("gh:issue:") &&
          !seenIssueRefs.has(item.externalRef);
        if (!isStalePr && !isStaleIssue) continue;

        core.updateItem(
          item.id,
          {
            completedAt: nowIso,
            meta: { ...item.meta, _ghAutoCompletedAt: nowIso },
          },
          senseOptions,
        );
        autoCompletedMap[item.externalRef] = nowIso;
        autoCompletedDirty = true;
        updated += 1;
      }

      // Also track manually completed GitHub items whose request/assignment has disappeared, so
      // when GitHub requests review (or assigns the issue) again later, the item reopens cleanly.
      const existingCompleted = core.listCompletedExternalItemsByPrefix("sense", "gh:");
      for (const item of existingCompleted) {
        if (!item.externalRef || item.externalRef in absentCompletedMap) continue;
        if (item.spaceId && item.statusId && getCanceledIds(item.spaceId).has(item.statusId)) {
          continue;
        }
        const isAbsentPr =
          canReconcilePrs &&
          item.externalRef.startsWith("gh:pr:") &&
          !seenPrRefs.has(item.externalRef);
        const isAbsentIssue =
          canReconcileIssues &&
          item.externalRef.startsWith("gh:issue:") &&
          !seenIssueRefs.has(item.externalRef);
        if (!isAbsentPr && !isAbsentIssue) continue;

        absentCompletedMap[item.externalRef] = nowIso;
        absentCompletedDirty = true;
      }
    }

    if (autoCompletedDirty) {
      // Bound persisted map to the 500 most recent auto-completed refs
      const entries = Object.entries(autoCompletedMap)
        .sort((a, b) => (a[1] > b[1] ? -1 : 1))
        .slice(0, 500);
      core.setAppStateJson(GH_AUTO_COMPLETED_STATE_KEY, Object.fromEntries(entries));
    }
    if (absentCompletedDirty) {
      const entries = Object.entries(absentCompletedMap)
        .sort((a, b) => (a[1] > b[1] ? -1 : 1))
        .slice(0, 500);
      core.setAppStateJson(GH_ABSENT_COMPLETED_STATE_KEY, Object.fromEntries(entries));
    }
  });

  return {
    connector: "github",
    created,
    updated,
    skipped,
    totalProcessed: reviewPrs.length + assignedIssues.length,
    batchId: created + updated > 0 ? batchId : null,
    ...(inTrash > 0 ? { inTrash } : {}),
    ...(reviewPrs.length >= GH_SEARCH_LIMIT ? { truncatedPrs: true } : {}),
    ...(assignedIssues.length >= GH_SEARCH_LIMIT ? { truncatedIssues: true } : {}),
  };
}
