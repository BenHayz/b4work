import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { extname } from "node:path";
import { promisify } from "node:util";
import { cleanLine, cleanText, getLocalDateKey, shiftDateKey } from "@b4work/contracts";
import type { B4WorkCore, MutationOptions } from "./b4work.ts";
import { B4WorkError } from "./errors.ts";
import {
  type ParsedVtimezone,
  parseIcsContentLine,
  parseIcsVtimezones,
  type ResolvedIcsTimezone,
  resolveIcsTimezone,
  zonedWallClockToDate,
} from "./icsTimezones.ts";
import { hasItemCoveringPrUrl, hasOpenDescendantSubtasks, normalizePrUrl } from "./t3Sync.ts";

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
  /** Date-only (`VALUE=DATE`) EXDATE keys in source calendar dates for timed recurring events. */
  sourceExdates?: string[];
  summary: string;
  description: string;
  location: string;
  dateKey: string;
  /** Inclusive end date (YYYY-MM-DD). Equals `dateKey` for single-day events. */
  endDateKey?: string;
  startTimeLabel: string | null;
  endTimeLabel?: string | null;
  /** Elapsed minutes for timed events when `DTEND` or `DURATION` is present. */
  durationMinutes?: number | null;
  allDay: boolean;
  /** Source wall-clock date (YYYY-MM-DD) before converting to local timezone. */
  sourceDateKey?: string;
  /** Source wall-clock time-of-day before converting to local timezone. */
  sourceTime?: { hour: number; minute: number; second: number } | null;
  /** Raw TZID parameter from DTSTART, if present. */
  sourceTzid?: string;
  /** Resolved timezone descriptor for DTSTART (IANA, VTIMEZONE, or fixed offset). */
  sourceTimezone?: ResolvedIcsTimezone | null;
  /** True when DTSTART was specified in UTC (`...Z`). */
  sourceIsUtc?: boolean;
  /** Exact elapsed milliseconds from DTSTART to DTEND/DURATION for timed events. */
  durationMs?: number | null;
  /** Nominal positive `DURATION` (`days` + `seconds`) when `DTEND` was absent. */
  durationSpec?: { days: number; seconds: number } | null;
}

export interface ParsedIcsInvitation {
  dateKey: string;
  endDateKey: string | null;
  startTimeLabel: string | null;
  endTimeLabel: string | null;
  allDay: boolean;
  summary: string | null;
  location: string | null;
  canceled: boolean;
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

interface ParsedIcsDatePoint {
  dateKey: string;
  startTimeLabel: string | null;
  allDay: boolean;
  localDate: Date | null;
  timestampMs: number | null;
  isMidnight: boolean;
  sourceDateKey: string;
  sourceTime: { hour: number; minute: number; second: number } | null;
  sourceIsUtc: boolean;
  sourceTimezone: ResolvedIcsTimezone | null;
}

function formatLocalHhMm(dt: Date): string {
  const hh = String(dt.getHours()).padStart(2, "0");
  const mm = String(dt.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function wallClockInSourceToDate(
  dateKey: string,
  time: { hour: number; minute: number; second: number },
  sourceIsUtc: boolean,
  sourceTimezone: ResolvedIcsTimezone | null,
): Date {
  const [y = 2026, m = 1, d = 1] = dateKey.split("-").map(Number);
  if (sourceIsUtc) {
    return new Date(Date.UTC(y, m - 1, d, time.hour, time.minute, time.second));
  }
  if (sourceTimezone) {
    return (
      zonedWallClockToDate(y, m, d, time.hour, time.minute, time.second, sourceTimezone) ??
      new Date(y, m - 1, d, time.hour, time.minute, time.second)
    );
  }
  return new Date(y, m - 1, d, time.hour, time.minute, time.second);
}

function parseIcsDatePoint(
  rawVal: string,
  tzid?: string,
  vtimezones?: ReadonlyMap<string, ParsedVtimezone>,
): ParsedIcsDatePoint | null {
  const val = rawVal.trim();
  // All-day: YYYYMMDD
  const dateOnly = val.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    const dk = `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
    return {
      dateKey: dk,
      startTimeLabel: null,
      allDay: true,
      localDate: null,
      timestampMs: null,
      isMidnight: true,
      sourceDateKey: dk,
      sourceTime: null,
      sourceIsUtc: false,
      sourceTimezone: null,
    };
  }
  // Timestamp: YYYYMMDDTHHMMSS or YYYYMMDDTHHMMSSZ
  const dateTime = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!dateTime) return null;

  const hour = Number(dateTime[4]);
  const minute = Number(dateTime[5]);
  const second = Number(dateTime[6]);
  const isUtc = dateTime[7] === "Z";
  const sourceDateKey = `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}`;
  const sourceTime = { hour, minute, second };
  const sourceTimezone = !isUtc && tzid ? resolveIcsTimezone(tzid, vtimezones) : null;
  const dt = wallClockInSourceToDate(sourceDateKey, sourceTime, isUtc, sourceTimezone);

  return {
    dateKey: getLocalDateKey(dt),
    startTimeLabel: formatLocalHhMm(dt),
    allDay: false,
    localDate: dt,
    timestampMs: dt.getTime(),
    isMidnight: dt.getHours() === 0 && dt.getMinutes() === 0 && dt.getSeconds() === 0,
    sourceDateKey,
    sourceTime,
    sourceIsUtc: isUtc,
    sourceTimezone,
  };
}

function parseIcsDate(
  rawVal: string,
  tzid?: string,
  vtimezones?: ReadonlyMap<string, ParsedVtimezone>,
): { dateKey: string; startTimeLabel: string | null; allDay: boolean } | null {
  const pt = parseIcsDatePoint(rawVal, tzid, vtimezones);
  if (!pt) return null;
  return { dateKey: pt.dateKey, startTimeLabel: pt.startTimeLabel, allDay: pt.allDay };
}

/**
 * Parses an RFC 5545 positive `DURATION` (`P5D`, `P1W`, `PT2H30M`, `P1DT2H`, etc.).
 * Negative or zero durations return `null`.
 */
function parseIcsDuration(rawVal: string): { days: number; seconds: number } | null {
  const val = rawVal.trim();
  const match = val.match(
    /^([+-])?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i,
  );
  if (!match) return null;
  if (match[1] === "-") return null;
  const hasAny = match.slice(2).some((part) => part !== undefined);
  if (!hasAny) return null;

  const weeks = match[2] ? Number(match[2]) : 0;
  const rawDays = match[3] ? Number(match[3]) : 0;
  const hours = match[4] ? Number(match[4]) : 0;
  const minutes = match[5] ? Number(match[5]) : 0;
  const secs = match[6] ? Number(match[6]) : 0;

  const days = weeks * 7 + rawDays;
  const seconds = hours * 3600 + minutes * 60 + secs;
  if (days === 0 && seconds === 0) return null;
  if (days > 3660 || seconds > 3660 * 86_400) return null;
  return { days, seconds };
}

function resolveTimedEndFromDates(
  startDateKey: string,
  startDt: Date,
  endDt: Date,
): {
  endDateKey: string;
  endTimeLabel: string | null;
  durationMinutes: number | null;
  durationMs: number | null;
} {
  const diffMs = endDt.getTime() - startDt.getTime();
  if (diffMs <= 0) {
    return {
      endDateKey: startDateKey,
      endTimeLabel: null,
      durationMinutes: null,
      durationMs: null,
    };
  }
  const durationMinutes = Math.round(diffMs / 60_000);
  const rawEndKey = getLocalDateKey(endDt);
  const isMidnight = endDt.getHours() === 0 && endDt.getMinutes() === 0 && endDt.getSeconds() === 0;
  let endDateKey: string;
  let endTimeLabel: string | null;
  if (isMidnight && rawEndKey > startDateKey) {
    const inclusive = shiftDateKey(rawEndKey, -1);
    endDateKey = inclusive >= startDateKey ? inclusive : startDateKey;
    endTimeLabel = endDateKey === startDateKey ? "00:00" : null;
  } else {
    endDateKey = rawEndKey >= startDateKey ? rawEndKey : startDateKey;
    endTimeLabel = formatLocalHhMm(endDt);
  }
  if (diffDaysSimple(startDateKey, endDateKey) > 365) {
    endDateKey = shiftDateKey(startDateKey, 365);
  }
  return { endDateKey, endTimeLabel, durationMinutes, durationMs: diffMs };
}

function resolveIcsEndAndDuration(
  start: ParsedIcsDatePoint,
  dtendRaw: string,
  dtendTzid: string | undefined,
  durationRaw: string,
  vtimezones?: ReadonlyMap<string, ParsedVtimezone>,
): {
  endDateKey: string;
  endTimeLabel: string | null;
  durationMinutes: number | null;
  durationMs: number | null;
  durationSpec: { days: number; seconds: number } | null;
} {
  let endDateKey = start.dateKey;
  let endTimeLabel: string | null = null;
  let durationMinutes: number | null = null;
  let durationMs: number | null = null;
  let durationSpec: { days: number; seconds: number } | null = null;

  if (dtendRaw) {
    const end = parseIcsDatePoint(dtendRaw, dtendTzid, vtimezones);
    if (end) {
      if (start.allDay) {
        if (end.allDay || end.isMidnight) {
          const inclusive = shiftDateKey(end.dateKey, -1);
          endDateKey = inclusive >= start.dateKey ? inclusive : start.dateKey;
        } else {
          endDateKey = end.dateKey >= start.dateKey ? end.dateKey : start.dateKey;
        }
      } else if (!end.allDay && start.localDate && end.localDate) {
        const resolved = resolveTimedEndFromDates(start.dateKey, start.localDate, end.localDate);
        endDateKey = resolved.endDateKey;
        endTimeLabel = resolved.endTimeLabel;
        durationMinutes = resolved.durationMinutes;
        durationMs = resolved.durationMs;
      } else if (end.allDay) {
        const inclusive = shiftDateKey(end.dateKey, -1);
        endDateKey = inclusive >= start.dateKey ? inclusive : start.dateKey;
      }
    }
  } else if (durationRaw) {
    const dur = parseIcsDuration(durationRaw);
    if (dur) {
      durationSpec = dur;
      if (start.allDay) {
        const totalDays = dur.days + Math.floor(dur.seconds / 86_400);
        if (totalDays >= 2) {
          endDateKey = shiftDateKey(start.dateKey, totalDays - 1);
        }
      } else if (start.localDate && start.sourceTime) {
        const endSourceDateKey =
          dur.days > 0 ? shiftDateKey(start.sourceDateKey, dur.days) : start.sourceDateKey;
        const baseEnd = wallClockInSourceToDate(
          endSourceDateKey,
          start.sourceTime,
          start.sourceIsUtc,
          start.sourceTimezone,
        );
        const endDt = new Date(baseEnd.getTime() + dur.seconds * 1000);
        const resolved = resolveTimedEndFromDates(start.dateKey, start.localDate, endDt);
        endDateKey = resolved.endDateKey;
        endTimeLabel = resolved.endTimeLabel;
        durationMinutes = resolved.durationMinutes;
        durationMs = resolved.durationMs;
      }
    }
  }

  // Cap unreasonable spans so malformed calendars cannot expand thousands of days.
  if (diffDaysSimple(start.dateKey, endDateKey) > 365) {
    endDateKey = shiftDateKey(start.dateKey, 365);
  }

  return { endDateKey, endTimeLabel, durationMinutes, durationMs, durationSpec };
}

function icsEstimatedMinutes(ev: ParsedIcsEvent): number | null {
  if (ev.allDay) return null;
  if (ev.endDateKey && ev.endDateKey > ev.dateKey) return null;
  if (ev.durationMinutes === null || ev.durationMinutes === undefined) return null;
  if (ev.durationMinutes < 1 || ev.durationMinutes >= 1440) return null;
  return Math.min(480, ev.durationMinutes);
}

function buildIcsEventPayload(
  ev: ParsedIcsEvent,
  calendarName?: string | null,
): {
  title: string;
  description: string;
  estimatedMinutes: number | null;
  meta: Record<string, unknown>;
} {
  const isMultiDay = Boolean(ev.endDateKey && ev.endDateKey > ev.dateKey);
  const title = ev.startTimeLabel ? `${ev.startTimeLabel} ${ev.summary}` : ev.summary;
  const descParts: string[] = [];
  if (isMultiDay && ev.endDateKey) {
    descParts.push(
      ev.endTimeLabel ? `Ends: ${ev.endDateKey} ${ev.endTimeLabel}` : `Ends: ${ev.endDateKey}`,
    );
  }
  if (ev.location) descParts.push(`Location: ${ev.location}`);
  if (ev.description) descParts.push(ev.description);
  const meta: Record<string, unknown> = {
    connector: "ics",
    uid: ev.uid,
    ...(calendarName ? { calendarName } : {}),
    startTime: ev.startTimeLabel,
    location: ev.location || null,
    allDay: ev.allDay,
    endDate: isMultiDay ? (ev.endDateKey ?? null) : null,
    endTime: ev.endTimeLabel ?? null,
  };
  return {
    title: title.slice(0, 240),
    description: descParts.join("\n\n"),
    estimatedMinutes: icsEstimatedMinutes(ev),
    meta,
  };
}

interface ParsedIcsCalendar {
  events: ParsedIcsEvent[];
  cancelledOverridesByUid: Map<string, Set<string>>;
  cancelledMasterUids: Set<string>;
  calendarName: string | null;
}

function parseIcsCalendar(icsText: string): ParsedIcsCalendar {
  const lines = unfoldIcsLines(icsText);
  const vtimezones = parseIcsVtimezones(lines);
  const events: ParsedIcsEvent[] = [];
  const cancelledOverridesByUid = new Map<string, Set<string>>();
  const cancelledMasterUids = new Set<string>();
  let calendarName: string | null = null;

  // Track nested components (e.g. VALARM inside VEVENT) so child blocks never clobber VEVENT fields!
  const componentStack: string[] = [];
  let uid = "";
  let recurrenceId = "";
  let recurrenceTzid: string | undefined;
  let rrule = "";
  let timedExdates: string[] = [];
  let dateOnlyExdates: string[] = [];
  let summary = "";
  let description = "";
  let location = "";
  let dtstartRaw = "";
  let dtstartTzid: string | undefined;
  let dtendRaw = "";
  let dtendTzid: string | undefined;
  let durationRaw = "";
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
        timedExdates = [];
        dateOnlyExdates = [];
        summary = "";
        description = "";
        location = "";
        dtstartRaw = "";
        dtstartTzid = undefined;
        dtendRaw = "";
        dtendTzid = undefined;
        durationRaw = "";
        status = "";
      }
      continue;
    }
    if (upper.startsWith("END:")) {
      const comp = upper.slice(4).trim();
      const top = componentStack[componentStack.length - 1];
      if (comp === "VEVENT" && top === "VEVENT") {
        const recDate = recurrenceId
          ? parseIcsDate(recurrenceId, recurrenceTzid, vtimezones)
          : null;
        if (status.toUpperCase() === "CANCELLED") {
          // Record cancelled RECURRENCE-ID dates AND cancelled whole events BEFORE discarding!
          if (uid && recDate) {
            const set = cancelledOverridesByUid.get(uid) ?? new Set<string>();
            set.add(recDate.dateKey);
            cancelledOverridesByUid.set(uid, set);
          } else if (uid && !recurrenceId) {
            cancelledMasterUids.add(uid);
          }
        } else {
          const parsedDate = parseIcsDatePoint(dtstartRaw, dtstartTzid, vtimezones);
          if (parsedDate && summary) {
            const resolvedEnd = resolveIcsEndAndDuration(
              parsedDate,
              dtendRaw,
              dtendTzid,
              durationRaw,
              vtimezones,
            );
            const finalExdates = parsedDate.allDay
              ? [...timedExdates, ...dateOnlyExdates]
              : timedExdates;
            const finalSourceExdates = parsedDate.allDay ? [] : dateOnlyExdates;
            events.push({
              uid: uid || `${parsedDate.dateKey}-${summary.slice(0, 32)}`,
              ...(recurrenceId ? { recurrenceId } : {}),
              ...(recDate ? { recurrenceDateKey: recDate.dateKey } : {}),
              ...(rrule ? { rrule } : {}),
              ...(finalExdates.length > 0 ? { exdates: finalExdates } : {}),
              ...(finalSourceExdates.length > 0 ? { sourceExdates: finalSourceExdates } : {}),
              summary,
              description,
              location,
              dateKey: parsedDate.dateKey,
              endDateKey: resolvedEnd.endDateKey,
              startTimeLabel: parsedDate.startTimeLabel,
              endTimeLabel: resolvedEnd.endTimeLabel,
              durationMinutes: resolvedEnd.durationMinutes,
              allDay: parsedDate.allDay,
              sourceDateKey: parsedDate.sourceDateKey,
              sourceTime: parsedDate.sourceTime,
              ...(dtstartTzid ? { sourceTzid: dtstartTzid } : {}),
              ...(parsedDate.sourceTimezone ? { sourceTimezone: parsedDate.sourceTimezone } : {}),
              ...(parsedDate.sourceIsUtc ? { sourceIsUtc: true } : {}),
              ...(resolvedEnd.durationMs !== null ? { durationMs: resolvedEnd.durationMs } : {}),
              ...(resolvedEnd.durationSpec ? { durationSpec: resolvedEnd.durationSpec } : {}),
            });
          }
        }
      }
      if (top === comp) {
        componentStack.pop();
      }
      continue;
    }

    const parsedLine = parseIcsContentLine(line);
    if (!parsedLine) continue;

    // Read VCALENDAR-level calendar name (`X-WR-CALNAME`) so re-imports of the same calendar
    // can safely remove deleted events without affecting events imported from other calendars.
    if (componentStack[componentStack.length - 1] === "VCALENDAR") {
      if (parsedLine.name === "X-WR-CALNAME" && !calendarName) {
        const parsedName = cleanLine(unescapeIcsText(parsedLine.value)).slice(0, 120);
        if (parsedName) calendarName = parsedName;
      }
      continue;
    }

    // Only read properties directly inside VEVENT (skip nested VALARM, etc.)
    if (componentStack[componentStack.length - 1] !== "VEVENT") continue;

    switch (parsedLine.name) {
      case "UID":
        uid = cleanLine(parsedLine.value);
        break;
      case "RECURRENCE-ID":
        recurrenceId = parsedLine.value.trim();
        recurrenceTzid = parsedLine.params.get("TZID");
        break;
      case "RRULE":
        rrule = parsedLine.value.trim();
        break;
      case "EXDATE": {
        const exTzid = parsedLine.params.get("TZID");
        for (const token of parsedLine.value.split(",")) {
          const parsedEx = parseIcsDatePoint(token.trim(), exTzid, vtimezones);
          if (parsedEx) {
            if (parsedEx.allDay) {
              dateOnlyExdates.push(parsedEx.sourceDateKey);
            } else {
              timedExdates.push(parsedEx.dateKey);
            }
          }
        }
        break;
      }
      case "SUMMARY":
        summary = cleanLine(unescapeIcsText(parsedLine.value));
        break;
      case "DESCRIPTION":
        description = cleanText(unescapeIcsText(parsedLine.value)).trim();
        break;
      case "LOCATION":
        location = cleanLine(unescapeIcsText(parsedLine.value));
        break;
      case "DTSTART":
        dtstartRaw = parsedLine.value.trim();
        dtstartTzid = parsedLine.params.get("TZID");
        break;
      case "DTEND":
        dtendRaw = parsedLine.value.trim();
        dtendTzid = parsedLine.params.get("TZID");
        break;
      case "DURATION":
        durationRaw = parsedLine.value.trim();
        break;
      case "STATUS":
        status = parsedLine.value.trim();
        break;
    }
  }

  return { events, cancelledOverridesByUid, cancelledMasterUids, calendarName };
}

export function parseIcsEvents(icsText: string): ParsedIcsEvent[] {
  return parseIcsCalendar(icsText).events;
}

/**
 * Parses the first calendar invitation (`VEVENT`) from an email's `text/calendar` part.
 * Unlike `parseIcsEvents`, allows an empty `SUMMARY` (since the email subject often carries the
 * meeting name) and preserves canceled invitations (`METHOD:CANCEL` or `STATUS:CANCELLED`).
 */
export function parseIcsInvitation(icsText: string): ParsedIcsInvitation | null {
  const lines = unfoldIcsLines(icsText);
  const vtimezones = parseIcsVtimezones(lines);
  const componentStack: string[] = [];
  let method = "";
  let summary = "";
  let location = "";
  let dtstartRaw = "";
  let dtstartTzid: string | undefined;
  let dtendRaw = "";
  let dtendTzid: string | undefined;
  let durationRaw = "";
  let status = "";

  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper.startsWith("BEGIN:")) {
      const comp = upper.slice(6).trim();
      componentStack.push(comp);
      if (comp === "VEVENT" && componentStack.length <= 2) {
        summary = "";
        location = "";
        dtstartRaw = "";
        dtstartTzid = undefined;
        dtendRaw = "";
        dtendTzid = undefined;
        durationRaw = "";
        status = "";
      }
      continue;
    }
    if (upper.startsWith("END:")) {
      const comp = upper.slice(4).trim();
      const top = componentStack[componentStack.length - 1];
      if (comp === "VEVENT" && top === "VEVENT") {
        const parsedDate = parseIcsDatePoint(dtstartRaw, dtstartTzid, vtimezones);
        if (parsedDate) {
          const resolvedEnd = resolveIcsEndAndDuration(
            parsedDate,
            dtendRaw,
            dtendTzid,
            durationRaw,
            vtimezones,
          );
          return {
            dateKey: parsedDate.dateKey,
            endDateKey:
              resolvedEnd.endDateKey && resolvedEnd.endDateKey > parsedDate.dateKey
                ? resolvedEnd.endDateKey
                : null,
            startTimeLabel: parsedDate.startTimeLabel,
            endTimeLabel: resolvedEnd.endTimeLabel,
            allDay: parsedDate.allDay,
            summary: summary || null,
            location: location || null,
            canceled: method === "CANCEL" || status.toUpperCase() === "CANCELLED",
          };
        }
      }
      if (top === comp) componentStack.pop();
      continue;
    }

    const parsedLine = parseIcsContentLine(line);
    if (!parsedLine) continue;

    if (componentStack[componentStack.length - 1] === "VCALENDAR" && parsedLine.name === "METHOD") {
      method = parsedLine.value.trim().toUpperCase();
      continue;
    }
    if (componentStack[componentStack.length - 1] !== "VEVENT") continue;

    switch (parsedLine.name) {
      case "SUMMARY":
        summary = cleanLine(unescapeIcsText(parsedLine.value));
        break;
      case "LOCATION":
        location = cleanLine(unescapeIcsText(parsedLine.value));
        break;
      case "DTSTART":
        dtstartRaw = parsedLine.value.trim();
        dtstartTzid = parsedLine.params.get("TZID");
        break;
      case "DTEND":
        dtendRaw = parsedLine.value.trim();
        dtendTzid = parsedLine.params.get("TZID");
        break;
      case "DURATION":
        durationRaw = parsedLine.value.trim();
        break;
      case "STATUS":
        status = parsedLine.value.trim();
        break;
    }
  }

  return null;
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
  return new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, d ?? 1)).getUTCDay();
}

const SUPPORTED_RRULE_KEYS = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "BYDAY",
  "BYMONTHDAY",
  "BYMONTH",
  "BYSETPOS",
  "WKST",
]);

function applyBySetPos(dates: readonly string[], bySetPosRaw: string | undefined): string[] | null {
  if (!bySetPosRaw) return [...dates];
  const out = new Set<string>();
  for (const rawTok of bySetPosRaw.split(",")) {
    const pos = Number(rawTok);
    if (!Number.isInteger(pos) || pos === 0 || pos < -366 || pos > 366) return null;
    const picked = pos > 0 ? dates[pos - 1] : dates[dates.length + pos];
    if (picked !== undefined) out.add(picked);
  }
  return Array.from(out).sort();
}

function parseByMonthTokens(byMonthRaw: string): number[] | null {
  const out = new Set<number>();
  for (const rawTok of byMonthRaw.split(",")) {
    const num = Number(rawTok);
    if (!Number.isInteger(num) || num < 1 || num > 12) return null;
    out.add(num);
  }
  return Array.from(out).sort((a, b) => a - b);
}

/** Resolve all matching dates inside a full `year` for YEARLY BYDAY without BYMONTH (e.g. `1MO`, `-1FR`, `MO`). */
function resolveYearlyByDayDates(year: number, tokens: readonly string[]): string[] | null {
  const daysByDow: string[][] = [[], [], [], [], [], [], []];
  for (let m1 = 1; m1 <= 12; m1 += 1) {
    const lastDay = new Date(Date.UTC(year, m1, 0)).getUTCDate();
    for (let d = 1; d <= lastDay; d += 1) {
      const dow = new Date(Date.UTC(year, m1 - 1, d)).getUTCDay();
      daysByDow[dow]?.push(formatYmd(year, m1, d));
    }
  }
  const out = new Set<string>();
  for (const rawTok of tokens) {
    const m = rawTok.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
    if (!m) return null;
    const ord = m[1] ? Number(m[1]) : null;
    const dow = ICS_DAY_TO_JS[m[2] as string];
    if (dow === undefined || ord === 0) return null;
    const matching = daysByDow[dow] ?? [];
    if (ord === null) {
      for (const dk of matching) out.add(dk);
    } else if (ord > 0) {
      const picked = matching[ord - 1];
      if (picked !== undefined) out.add(picked);
    } else {
      const picked = matching[matching.length + ord];
      if (picked !== undefined) out.add(picked);
    }
  }
  return Array.from(out).sort();
}

function resolveMonthCandidates(
  year: number,
  month1: number,
  byDayRaw: string | undefined,
  byMonthDayRaw: string | undefined,
  origDay: number,
): string[] | null {
  if (byDayRaw && byMonthDayRaw) {
    const byDayDates = resolveMonthlyByDayDates(year, month1, byDayRaw.split(","));
    const byMonthDayDates = resolveMonthlyByMonthDayDates(year, month1, byMonthDayRaw.split(","));
    if (!byDayDates || !byMonthDayDates) return null;
    const allowed = new Set(byMonthDayDates);
    return byDayDates.filter((dk) => allowed.has(dk));
  }
  if (byDayRaw) {
    return resolveMonthlyByDayDates(year, month1, byDayRaw.split(","));
  }
  if (byMonthDayRaw) {
    return resolveMonthlyByMonthDayDates(year, month1, byMonthDayRaw.split(","));
  }
  // Per RFC 5545 §3.3.10, MONTHLY/YEARLY without BYDAY/BYMONTHDAY skips months lacking DTSTART's day (e.g. Feb 29 in non-leap years, Jan 31 in Feb)
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  return origDay <= lastDay ? [formatYmd(year, month1, origDay)] : [];
}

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
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  const out = new Set<string>();
  for (const rawTok of tokens) {
    const m = rawTok.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
    if (!m) return null;
    const ord = m[1] ? Number(m[1]) : null;
    const dow = ICS_DAY_TO_JS[m[2] as string];
    if (dow === undefined || ord === 0) return null;

    const matchingDays: number[] = [];
    for (let d = 1; d <= lastDay; d += 1) {
      if (new Date(Date.UTC(year, month1 - 1, d)).getUTCDay() === dow) {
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
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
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

function parseHhMmLabel(
  label: string | null,
): { hour: number; minute: number; second: number } | null {
  if (!label) return null;
  const m = label.match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]), second: 0 };
}

function resolveEventSourceTimezone(ev: ParsedIcsEvent): ResolvedIcsTimezone | null {
  if (ev.sourceTimezone !== undefined) return ev.sourceTimezone;
  if (ev.sourceTzid) return resolveIcsTimezone(ev.sourceTzid);
  return null;
}

interface MaterializedIcsOccurrence {
  startDate: Date | null;
  dateKey: string;
  endDateKey: string;
  startTimeLabel: string | null;
  endTimeLabel: string | null;
  durationMinutes: number | null;
}

/**
 * Converts a single generated source wall-clock date into local `dateKey`, `startTimeLabel`,
 * `endDateKey`, `endTimeLabel`, and `durationMinutes`, accurately handling cross-timezone day
 * shifts and DST transitions in both the source and local timezones.
 */
function materializeIcsOccurrence(
  ev: ParsedIcsEvent,
  occSourceDateKey: string,
  spanDaysOffset: number,
): MaterializedIcsOccurrence {
  if (ev.allDay) {
    const endDateKey =
      spanDaysOffset > 0 ? shiftDateKey(occSourceDateKey, spanDaysOffset) : occSourceDateKey;
    return {
      startDate: null,
      dateKey: occSourceDateKey,
      endDateKey,
      startTimeLabel: null,
      endTimeLabel: null,
      durationMinutes: null,
    };
  }

  const sourceTime = ev.sourceTime ??
    parseHhMmLabel(ev.startTimeLabel) ?? {
      hour: 0,
      minute: 0,
      second: 0,
    };
  const sourceIsUtc = Boolean(ev.sourceIsUtc);
  const sourceTimezone = sourceIsUtc ? null : resolveEventSourceTimezone(ev);
  const occStartDate = wallClockInSourceToDate(
    occSourceDateKey,
    sourceTime,
    sourceIsUtc,
    sourceTimezone,
  );
  const localDateKey = getLocalDateKey(occStartDate);
  const localStartTimeLabel = formatLocalHhMm(occStartDate);

  let occEndDate: Date | null = null;
  if (ev.durationSpec && (ev.durationSpec.days > 0 || ev.durationMs == null)) {
    const endSourceDateKey =
      ev.durationSpec.days > 0
        ? shiftDateKey(occSourceDateKey, ev.durationSpec.days)
        : occSourceDateKey;
    const baseEnd = wallClockInSourceToDate(
      endSourceDateKey,
      sourceTime,
      sourceIsUtc,
      sourceTimezone,
    );
    occEndDate = new Date(baseEnd.getTime() + ev.durationSpec.seconds * 1000);
  } else if (typeof ev.durationMs === "number" && ev.durationMs > 0) {
    occEndDate = new Date(occStartDate.getTime() + ev.durationMs);
  } else if (typeof ev.durationMinutes === "number" && ev.durationMinutes > 0) {
    occEndDate = new Date(occStartDate.getTime() + ev.durationMinutes * 60_000);
  }

  if (occEndDate) {
    const resolved = resolveTimedEndFromDates(localDateKey, occStartDate, occEndDate);
    return {
      startDate: occStartDate,
      dateKey: localDateKey,
      endDateKey: resolved.endDateKey,
      startTimeLabel: localStartTimeLabel,
      endTimeLabel: resolved.endTimeLabel,
      durationMinutes: resolved.durationMinutes,
    };
  }

  return {
    startDate: occStartDate,
    dateKey: localDateKey,
    endDateKey: spanDaysOffset > 0 ? shiftDateKey(localDateKey, spanDaysOffset) : localDateKey,
    startTimeLabel: localStartTimeLabel,
    endTimeLabel: ev.endTimeLabel ?? null,
    durationMinutes: ev.durationMinutes ?? null,
  };
}

interface ParsedRruleUntil {
  /** Exact UTC cutoff instant for timed UNTIL values, or `null` for date-only UNTIL. */
  untilMs: number | null;
  /** Source-calendar date cutoff for date-only UNTIL (or generous ceiling for timed UNTIL). */
  untilSourceDateKey: string | null;
  /** Loop upper bound in source calendar dates. */
  sourceLoopCeiling: string;
  /** Local date key of UNTIL for sync reconciliation (`syncIcsToCore`). */
  localUntilDateKey: string;
}

function parseRruleUntil(rawUntil: string, ev: ParsedIcsEvent): ParsedRruleUntil | null {
  const val = rawUntil.trim();
  const dateOnly = val.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    const dk = `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`;
    let localUntilDateKey = dk;
    if (!ev.allDay && (ev.sourceIsUtc || ev.sourceTimezone || ev.sourceTzid)) {
      localUntilDateKey = materializeIcsOccurrence(ev, dk, 0).dateKey;
    }
    return {
      untilMs: null,
      untilSourceDateKey: dk,
      sourceLoopCeiling: dk,
      localUntilDateKey,
    };
  }

  const dateTime = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!dateTime) return null;

  const dk = `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}`;
  const time = {
    hour: Number(dateTime[4]),
    minute: Number(dateTime[5]),
    second: Number(dateTime[6]),
  };
  const isUtc = dateTime[7] === "Z";

  if (ev.allDay) {
    const dt = isUtc
      ? new Date(
          Date.UTC(
            Number(dateTime[1]),
            Number(dateTime[2]) - 1,
            Number(dateTime[3]),
            time.hour,
            time.minute,
            time.second,
          ),
        )
      : new Date(
          Number(dateTime[1]),
          Number(dateTime[2]) - 1,
          Number(dateTime[3]),
          time.hour,
          time.minute,
          time.second,
        );
    const localDk = isUtc ? getLocalDateKey(dt) : dk;
    return {
      untilMs: null,
      untilSourceDateKey: localDk,
      sourceLoopCeiling: localDk,
      localUntilDateKey: localDk,
    };
  }

  const sourceTz = isUtc ? null : resolveEventSourceTimezone(ev);
  const dt = wallClockInSourceToDate(dk, time, isUtc, sourceTz);
  const untilMs = dt.getTime();
  // Generous +2 day ceiling in source calendar dates; exact instant comparison (`<= untilMs`) stops precisely.
  const sourceLoopCeiling = shiftDateKey(dk, 2);
  return {
    untilMs,
    untilSourceDateKey: null,
    sourceLoopCeiling,
    localUntilDateKey: getLocalDateKey(dt),
  };
}

export interface ExpandedIcsOccurrence extends ParsedIcsEvent {
  fromRrule: boolean;
}

export interface ExpandedIcsResult {
  occurrences: ExpandedIcsOccurrence[];
  unsupportedRrule: boolean;
  untilDateKey: string | null;
}

/**
 * Expand RFC 5545 `RRULE` (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY` + `INTERVAL`, `COUNT`, `UNTIL`,
 * `BYDAY` including ordinals, positive/negative `BYMONTHDAY`, `BYMONTH`, `BYSETPOS`, `EXDATE`)
 * in the event's source timezone / UTC wall clock, converting each generated occurrence individually
 * into local time before filtering against `[fromKey, toKey]`, `EXDATE`, and `RECURRENCE-ID`.
 * Reports `unsupportedRrule: true` with empty occurrences if an unsupported RRULE modifier is
 * present rather than guessing dates.
 */
export function expandIcsEventOccurrencesDetailed(
  ev: ParsedIcsEvent,
  fromKey: string,
  toKey: string,
  suppressedDateKeys?: ReadonlySet<string>,
): ExpandedIcsResult {
  const spanDaysOffset =
    ev.endDateKey && ev.endDateKey > ev.dateKey
      ? Math.max(0, diffDaysSimple(ev.dateKey, ev.endDateKey))
      : 0;
  const effectiveLocalFromKey =
    spanDaysOffset > 0 ? shiftDateKey(fromKey, -spanDaysOffset) : fromKey;

  const excludedLocal = new Set<string>([...(ev.exdates ?? []), ...(suppressedDateKeys ?? [])]);
  const excludedSource = new Set<string>(ev.sourceExdates ?? []);

  const singleOccurrence = (): ExpandedIcsResult => {
    const endKey = spanDaysOffset > 0 ? shiftDateKey(ev.dateKey, spanDaysOffset) : ev.dateKey;
    const sourceKey = ev.sourceDateKey ?? ev.dateKey;
    if (
      ev.dateKey <= toKey &&
      endKey >= fromKey &&
      !excludedLocal.has(ev.dateKey) &&
      !excludedSource.has(sourceKey)
    ) {
      return {
        occurrences: [{ ...ev, endDateKey: endKey, fromRrule: false }],
        unsupportedRrule: false,
        untilDateKey: null,
      };
    }
    return { occurrences: [], unsupportedRrule: false, untilDateKey: null };
  };

  const unsupported = (): ExpandedIcsResult => ({
    occurrences: [],
    unsupportedRrule: true,
    untilDateKey: null,
  });

  if (!ev.rrule) {
    return singleOccurrence();
  }

  const ruleMap = new Map<string, string>();
  for (const part of ev.rrule.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return unsupported();
    const k = trimmed.slice(0, eq).trim().toUpperCase();
    const v = trimmed
      .slice(eq + 1)
      .trim()
      .toUpperCase();
    if (!SUPPORTED_RRULE_KEYS.has(k) || !v) {
      return unsupported();
    }
    ruleMap.set(k, v);
  }

  const freq = ruleMap.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") {
    return unsupported();
  }

  const rawInterval = ruleMap.get("INTERVAL");
  let interval = 1;
  if (rawInterval !== undefined) {
    const parsedInt = Number(rawInterval);
    if (!Number.isInteger(parsedInt) || parsedInt < 1 || parsedInt > 10_000) {
      return unsupported();
    }
    interval = parsedInt;
  }
  const rawWkst = ruleMap.get("WKST");
  let wkst = 1; // RFC 5545 default WKST is MO (Monday = 1)
  if (rawWkst !== undefined) {
    const parsedWkst = ICS_DAY_TO_JS[rawWkst];
    if (parsedWkst === undefined) return unsupported();
    wkst = parsedWkst;
  }
  const rawCount = ruleMap.get("COUNT");
  const hasCount = Boolean(rawCount);
  const maxCount = rawCount ? Math.max(1, Number(rawCount) || 1) : Number.POSITIVE_INFINITY;
  const rawUntil = ruleMap.get("UNTIL");
  const parsedUntil = rawUntil ? parseRruleUntil(rawUntil, ev) : null;
  if (rawUntil && !parsedUntil) return unsupported();
  const untilDateKey = parsedUntil?.localUntilDateKey ?? null;

  const byMonthRaw = ruleMap.get("BYMONTH");
  const byMonthList = byMonthRaw ? parseByMonthTokens(byMonthRaw) : null;
  if (byMonthRaw && !byMonthList) return unsupported();
  const byMonthSet = byMonthList ? new Set(byMonthList) : null;

  const bySetPosRaw = ruleMap.get("BYSETPOS");
  if (bySetPosRaw && applyBySetPos(["2026-01-01"], bySetPosRaw) === null) {
    return unsupported();
  }

  const sourceStartDateKey = ev.sourceDateKey ?? ev.dateKey;
  const hasTimezoneConversion =
    !ev.allDay && Boolean(ev.sourceIsUtc || ev.sourceTimezone || ev.sourceTzid);
  const tzPadDays = hasTimezoneConversion ? 2 : 0;
  const sourceEffectiveFromKey =
    tzPadDays > 0 ? shiftDateKey(effectiveLocalFromKey, -tzPadDays) : effectiveLocalFromKey;
  const windowUpperBound = tzPadDays > 0 ? shiftDateKey(toKey, tzPadDays) : toKey;
  const sourceLoopUpperBound =
    parsedUntil && parsedUntil.sourceLoopCeiling < windowUpperBound
      ? parsedUntil.sourceLoopCeiling
      : windowUpperBound;

  const results: ExpandedIcsOccurrence[] = [];
  const MAX_WINDOW_RESULTS = 60;
  const MAX_STEPS = 4000;

  let totalGenerated = 0;

  const emitSourceCandidate = (occSourceDateKey: string): "continue" | "stop" => {
    if (occSourceDateKey < sourceStartDateKey) return "continue";
    if (occSourceDateKey > sourceLoopUpperBound) return "stop";

    const mat = materializeIcsOccurrence(ev, occSourceDateKey, spanDaysOffset);
    if (parsedUntil) {
      if (parsedUntil.untilMs !== null && mat.startDate !== null) {
        if (mat.startDate.getTime() > parsedUntil.untilMs) return "stop";
      } else if (
        parsedUntil.untilSourceDateKey !== null &&
        occSourceDateKey > parsedUntil.untilSourceDateKey
      ) {
        return "stop";
      }
    }

    totalGenerated += 1;
    if (totalGenerated > maxCount) return "stop";

    if (
      mat.dateKey <= toKey &&
      mat.endDateKey >= fromKey &&
      !excludedLocal.has(mat.dateKey) &&
      !excludedSource.has(occSourceDateKey)
    ) {
      results.push({
        ...ev,
        dateKey: mat.dateKey,
        endDateKey: mat.endDateKey,
        startTimeLabel: mat.startTimeLabel,
        endTimeLabel: mat.endTimeLabel,
        durationMinutes: mat.durationMinutes,
        sourceDateKey: occSourceDateKey,
        fromRrule: true,
      });
      if (results.length >= MAX_WINDOW_RESULTS) return "stop";
    }
    return "continue";
  };

  if (freq === "DAILY") {
    if (ruleMap.has("BYMONTHDAY") || bySetPosRaw) return unsupported();
    const byDayRaw = ruleMap.get("BYDAY");
    let allowedDows: Set<number> | null = null;
    if (byDayRaw) {
      const parsedDows = new Set<number>();
      for (const tok of byDayRaw.split(",")) {
        const dow = ICS_DAY_TO_JS[tok];
        if (dow === undefined) return unsupported();
        parsedDows.add(dow);
      }
      allowedDows = parsedDows;
    }

    let cursor = sourceStartDateKey;
    // Fast-forward old unbounded DAILY series straight to the sync window so >5yr series never hit MAX_STEPS!
    if (!hasCount && cursor < sourceEffectiveFromKey) {
      const gapDays = diffDaysSimple(cursor, sourceEffectiveFromKey);
      const jumpSteps = Math.floor(gapDays / interval);
      if (jumpSteps > 0) {
        cursor = shiftDateKey(cursor, jumpSteps * interval);
      }
    }

    for (let step = 0; step < MAX_STEPS && cursor <= sourceLoopUpperBound; step += 1) {
      const curMonth = Number(cursor.slice(5, 7));
      if (
        (!allowedDows || allowedDows.has(dateKeyDayOfWeek(cursor))) &&
        (!byMonthSet || byMonthSet.has(curMonth))
      ) {
        if (emitSourceCandidate(cursor) === "stop") break;
      }
      cursor = shiftDateKey(cursor, interval);
    }
  } else if (freq === "WEEKLY") {
    if (ruleMap.has("BYMONTHDAY")) return unsupported();
    const offsetFromWkst = (dow: number): number => (dow - wkst + 7) % 7;
    const byDayRaw = ruleMap.get("BYDAY");
    let sortedOffsets: number[];
    if (byDayRaw) {
      const parsedOffsets: number[] = [];
      for (const tok of byDayRaw.split(",")) {
        const dow = ICS_DAY_TO_JS[tok];
        if (dow === undefined) return unsupported();
        parsedOffsets.push(offsetFromWkst(dow));
      }
      sortedOffsets = Array.from(new Set(parsedOffsets)).sort((a, b) => a - b);
    } else {
      sortedOffsets = [offsetFromWkst(dateKeyDayOfWeek(sourceStartDateKey))];
    }

    const startDow = dateKeyDayOfWeek(sourceStartDateKey);
    let weekStart = shiftDateKey(sourceStartDateKey, -offsetFromWkst(startDow));
    // Fast-forward old unbounded WEEKLY series to just before `sourceEffectiveFromKey`
    if (!hasCount && shiftDateKey(weekStart, 6) < sourceEffectiveFromKey) {
      const gapDays = diffDaysSimple(weekStart, sourceEffectiveFromKey);
      const jumpWeeks = Math.floor(gapDays / (7 * interval));
      if (jumpWeeks > 0) {
        weekStart = shiftDateKey(weekStart, jumpWeeks * 7 * interval);
      }
    }

    for (let step = 0; step < MAX_STEPS && weekStart <= sourceLoopUpperBound; step += 1) {
      let weekDates = sortedOffsets.map((offset) => shiftDateKey(weekStart, offset));
      if (byMonthSet) {
        weekDates = weekDates.filter((occ) => byMonthSet.has(Number(occ.slice(5, 7))));
      }
      if (bySetPosRaw) {
        const narrowed = applyBySetPos(weekDates, bySetPosRaw);
        if (!narrowed) return unsupported();
        weekDates = narrowed;
      }
      let stopped = false;
      for (const occ of weekDates) {
        if (emitSourceCandidate(occ) === "stop") {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
      weekStart = shiftDateKey(weekStart, 7 * interval);
    }
  } else if (freq === "MONTHLY") {
    const byDayRaw = ruleMap.get("BYDAY");
    const byMonthDayRaw = ruleMap.get("BYMONTHDAY");

    const [startY, startM, startD] = sourceStartDateKey.split("-").map(Number);
    const startYear = startY ?? 2026;
    const startMonth0 = (startM ?? 1) - 1;
    const origDay = startD ?? 1;

    let step = 0;
    if (!hasCount && sourceStartDateKey < sourceEffectiveFromKey) {
      const [fromY, fromM] = sourceEffectiveFromKey.split("-").map(Number);
      const monthGap = ((fromY ?? startYear) - startYear) * 12 + ((fromM ?? 1) - 1 - startMonth0);
      const jump = Math.floor(monthGap / interval);
      if (jump > 0) step = jump;
    }

    for (let iter = 0; iter < MAX_STEPS; iter += 1, step += 1) {
      const totalMonths = startYear * 12 + startMonth0 + step * interval;
      const curY = Math.floor(totalMonths / 12);
      const curM1 = (((totalMonths % 12) + 12) % 12) + 1;
      const monthStartKey = formatYmd(curY, curM1, 1);
      if (monthStartKey > sourceLoopUpperBound) break;
      if (byMonthSet && !byMonthSet.has(curM1)) continue;

      const rawMonthDates = resolveMonthCandidates(curY, curM1, byDayRaw, byMonthDayRaw, origDay);
      if (!rawMonthDates) return unsupported();
      const monthDates = applyBySetPos(rawMonthDates, bySetPosRaw);
      if (!monthDates) return unsupported();

      let stopped = false;
      for (const occ of monthDates) {
        if (emitSourceCandidate(occ) === "stop") {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
    }
  } else if (freq === "YEARLY") {
    const byDayRaw = ruleMap.get("BYDAY");
    const byMonthDayRaw = ruleMap.get("BYMONTHDAY");

    const [startY, startM, startD] = sourceStartDateKey.split("-").map(Number);
    const startYear = startY ?? 2026;
    const startMonth1 = startM ?? 1;
    const origDay = startD ?? 1;

    let step = 0;
    if (!hasCount && sourceStartDateKey < sourceEffectiveFromKey) {
      const [fromY] = sourceEffectiveFromKey.split("-").map(Number);
      const yearGap = (fromY ?? startYear) - startYear;
      const jump = Math.floor(yearGap / interval);
      if (jump > 0) step = jump;
    }

    for (let iter = 0; iter < MAX_STEPS; iter += 1, step += 1) {
      const curY = startYear + step * interval;
      if (formatYmd(curY, 1, 1) > sourceLoopUpperBound) break;

      let rawYearDates: string[] | null;
      if (byMonthList || !byDayRaw) {
        const months = byMonthList ?? [startMonth1];
        const collected = new Set<string>();
        let failed = false;
        for (const m1 of months) {
          const monthDates = resolveMonthCandidates(curY, m1, byDayRaw, byMonthDayRaw, origDay);
          if (!monthDates) {
            failed = true;
            break;
          }
          for (const dk of monthDates) collected.add(dk);
        }
        rawYearDates = failed ? null : Array.from(collected).sort();
      } else {
        const yearlyByDay = resolveYearlyByDayDates(curY, byDayRaw.split(","));
        if (!yearlyByDay) {
          rawYearDates = null;
        } else if (byMonthDayRaw) {
          const tokens = byMonthDayRaw.split(",");
          const allowed = new Set<string>();
          let failed = false;
          for (let m1 = 1; m1 <= 12; m1 += 1) {
            const md = resolveMonthlyByMonthDayDates(curY, m1, tokens);
            if (!md) {
              failed = true;
              break;
            }
            for (const dk of md) allowed.add(dk);
          }
          rawYearDates = failed ? null : yearlyByDay.filter((dk) => allowed.has(dk));
        } else {
          rawYearDates = yearlyByDay;
        }
      }
      if (!rawYearDates) return unsupported();

      const yearDates = applyBySetPos(rawYearDates, bySetPosRaw);
      if (!yearDates) return unsupported();

      let stopped = false;
      for (const occ of yearDates) {
        if (emitSourceCandidate(occ) === "stop") {
          stopped = true;
          break;
        }
      }
      if (stopped) break;
    }
  }

  return { occurrences: results, unsupportedRrule: false, untilDateKey };
}

export function expandIcsEventOccurrences(
  ev: ParsedIcsEvent,
  fromKey: string,
  toKey: string,
  suppressedDateKeys?: ReadonlySet<string>,
): ExpandedIcsOccurrence[] {
  return expandIcsEventOccurrencesDetailed(ev, fromKey, toKey, suppressedDateKeys).occurrences;
}

export interface ConnectorSyncResult {
  connector: "ics" | "github";
  created: number;
  updated: number;
  skipped: number;
  /** Items moved to the Trash because their event was canceled, excluded, ended earlier, or deleted. */
  removed?: number;
  /** Names of calendar events skipped because their RRULE cannot be expanded yet. */
  unsupportedEvents?: string[];
  totalProcessed: number;
  batchId: string | null;
  /** External items skipped because their B4Work item was deleted and is in Trash. */
  inTrash?: number;
  /** True when the PR search hit the per-sync limit and more items may exist on GitHub. */
  truncatedPrs?: boolean;
  /** True when the issue search hit the per-sync limit and more items may exist on GitHub. */
  truncatedIssues?: boolean;
}

function icsOccurrenceDateKeyForItem(item: {
  externalRef: string | null;
  scheduledFor: string | null;
  meta: Record<string, unknown>;
}): string | null {
  if (item.externalRef) {
    const suffixDate = item.externalRef.match(/:(\d{4}-\d{2}-\d{2})$/);
    if (suffixDate?.[1]) return suffixDate[1];
  }
  const snap = item.meta?._syncedSnapshot as { scheduledFor?: string | null } | undefined;
  if (typeof snap?.scheduledFor === "string" && /^\d{4}-\d{2}-\d{2}$/.test(snap.scheduledFor)) {
    return snap.scheduledFor;
  }
  return item.scheduledFor;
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
    throw new B4WorkError("VALIDATION", "That calendar file is too large (the limit is 5 MB).");
  }
  if (!rawText?.trim()) {
    throw new B4WorkError("VALIDATION", "Choose a calendar file (.ics) first.");
  }

  const today = core.todayDateKey();
  const fromKey = input.fromDateKey ?? shiftDateKey(today, -1);
  const toKey = input.toDateKey ?? shiftDateKey(today, 30);

  const {
    events: rawEvents,
    cancelledOverridesByUid,
    cancelledMasterUids,
    calendarName,
  } = parseIcsCalendar(rawText);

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

  const parsed: ExpandedIcsOccurrence[] = [];
  const unsupportedEvents: string[] = [];
  const unsupportedUids = new Set<string>();
  const masterUidsInFile = new Set<string>();
  const exdatesByUid = new Map<string, Set<string>>();
  const untilByUid = new Map<string, string>();
  const allActiveRefs = new Set<string>();

  for (const ev of rawEvents) {
    if (!ev.recurrenceId) {
      masterUidsInFile.add(ev.uid);
      if (!ev.rrule) {
        allActiveRefs.add(`ics:${ev.uid}`.slice(0, 250));
      }
      if (
        (ev.exdates && ev.exdates.length > 0) ||
        (ev.sourceExdates && ev.sourceExdates.length > 0)
      ) {
        const set = exdatesByUid.get(ev.uid) ?? new Set<string>();
        for (const d of ev.exdates ?? []) set.add(d);
        if (!ev.allDay && ev.sourceExdates) {
          for (const srcDate of ev.sourceExdates) {
            set.add(materializeIcsOccurrence(ev, srcDate, 0).dateKey);
          }
        }
        exdatesByUid.set(ev.uid, set);
      }
    } else {
      const overrideRef = `ics:${ev.uid}:${ev.recurrenceDateKey ?? ev.recurrenceId}`.slice(0, 250);
      allActiveRefs.add(overrideRef);
    }

    const expanded = expandIcsEventOccurrencesDetailed(
      ev,
      fromKey,
      toKey,
      ev.rrule ? overrideDatesByUid.get(ev.uid) : undefined,
    );
    if (expanded.unsupportedRrule) {
      unsupportedUids.add(ev.uid);
      if (ev.summary && !unsupportedEvents.includes(ev.summary)) {
        unsupportedEvents.push(ev.summary);
      }
      continue;
    }
    if (!ev.recurrenceId && expanded.untilDateKey) {
      untilByUid.set(ev.uid, expanded.untilDateKey);
    }
    for (const occ of expanded.occurrences) {
      parsed.push(occ);
      const extRef = (
        occ.recurrenceId
          ? `ics:${occ.uid}:${occ.recurrenceDateKey ?? occ.recurrenceId}`
          : occ.fromRrule
            ? `ics:${occ.uid}:${occ.dateKey}`
            : `ics:${occ.uid}`
      ).slice(0, 250);
      allActiveRefs.add(extRef);
    }
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;
  let removed = 0;

  const batchId = options.batchId ?? randomUUID();
  const senseOptions: MutationOptions = {
    ...options,
    batchId,
    actor: options.actor ?? { type: "system", id: "ics-sense" },
  };

  core.runInTransaction(() => {
    const alreadyRemovedRefs = new Set<string>();
    const removeExtRef = (extRef: string) => {
      if (allActiveRefs.has(extRef) || alreadyRemovedRefs.has(extRef)) return;
      if (core.cancelExternalItem("sense", extRef, senseOptions)) {
        alreadyRemovedRefs.add(extRef);
        removed += 1;
      }
    };

    // 1. Upsert/restore all active expanded occurrences (items previously placed in Trash by an
    //    earlier calendar cancellation come back automatically; user-deleted items stay in Trash!).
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
      const payload = buildIcsEventPayload(ev, calendarName);

      const outcome = core.upsertExternalItem(
        {
          source: "sense",
          externalRef: extRef,
          spaceId: input.spaceId ?? null,
          type: "task",
          title: payload.title,
          description: payload.description,
          scheduledFor: ev.dateKey,
          estimatedMinutes: payload.estimatedMinutes,
          meta: payload.meta,
        },
        senseOptions,
      );

      if (outcome.action === "created") created += 1;
      else if (outcome.action === "updated") updated += 1;
      else skipped += 1;
    }

    // 2. If a RECURRENCE-ID override or non-recurring event moved an already-synced item OUTSIDE
    //    [fromKey, toKey], update the synced item in place ONLY when its date actually changed
    //    compared to our last synced snapshot. Never delete an item just because an unchanged
    //    historical event aged behind `fromKey` (which would wipe user notes, reschedules, and subtasks!).
    for (const ev of rawEvents) {
      if (!ev.recurrenceId && ev.rrule) continue;
      const evEndKey = ev.endDateKey && ev.endDateKey > ev.dateKey ? ev.endDateKey : ev.dateKey;
      if (ev.dateKey <= toKey && evEndKey >= fromKey) continue;
      const extRef = (
        ev.recurrenceId
          ? `ics:${ev.uid}:${ev.recurrenceDateKey ?? ev.recurrenceId}`
          : `ics:${ev.uid}`
      ).slice(0, 250);
      const existing = core.getActiveExternalItem("sense", extRef);
      if (!existing) continue;
      const prevSyncedDate = (
        existing.meta?._syncedSnapshot as { scheduledFor?: string | null } | undefined
      )?.scheduledFor;
      if (prevSyncedDate === ev.dateKey) continue;

      const payload = buildIcsEventPayload(ev, calendarName);
      const outcome = core.upsertExternalItem(
        {
          source: "sense",
          externalRef: extRef,
          spaceId: input.spaceId ?? null,
          type: "task",
          title: payload.title,
          description: payload.description,
          scheduledFor: ev.dateKey,
          estimatedMinutes: payload.estimatedMinutes,
          meta: payload.meta,
        },
        senseOptions,
      );
      if (outcome.action === "updated") updated += 1;
    }

    // 3. Soft-delete previously synced occurrences explicitly canceled via RECURRENCE-ID STATUS:CANCELLED.
    for (const [uid, cancelledDates] of cancelledOverridesByUid.entries()) {
      for (const dateKey of cancelledDates) {
        const extRef = `ics:${uid}:${dateKey}`.slice(0, 250);
        removeExtRef(extRef);
      }
    }

    // 4. Reconcile active ICS items for whole-event STATUS:CANCELLED, EXDATE, shortened UNTIL/COUNT
    //    or changed RRULE, and events deleted from the same named calendar (`X-WR-CALNAME`).
    const activeIcsItems = core.listActiveExternalItemsByPrefix("sense", "ics:");
    for (const item of activeIcsItems) {
      const extRef = item.externalRef;
      if (!extRef || allActiveRefs.has(extRef) || alreadyRemovedRefs.has(extRef)) continue;
      const itemUid =
        typeof item.meta?.uid === "string" && item.meta.uid
          ? item.meta.uid
          : extRef.slice(4).replace(/:\d{4}-\d{2}-\d{2}$/, "");
      if (unsupportedUids.has(itemUid)) continue;

      const occDate = icsOccurrenceDateKeyForItem(item);
      const isSingleEventRef = extRef === `ics:${itemUid}`;

      // (a) Whole event canceled (`STATUS:CANCELLED` on master / single VEVENT)
      if (cancelledMasterUids.has(itemUid)) {
        if (isSingleEventRef || !occDate || occDate >= fromKey) {
          removeExtRef(extRef);
        }
        continue;
      }

      // (b) Master VEVENT is still in this file: remove EXDATEs, occurrences past shortened UNTIL,
      //     and occurrences inside `[fromKey, toKey]` dropped by COUNT or RRULE edits.
      if (masterUidsInFile.has(itemUid)) {
        const exdates = exdatesByUid.get(itemUid);
        const untilKey = untilByUid.get(itemUid);
        if (occDate && exdates?.has(occDate)) {
          removeExtRef(extRef);
          continue;
        }
        if (occDate && untilKey && occDate > untilKey) {
          removeExtRef(extRef);
          continue;
        }
        if (occDate && occDate >= fromKey && occDate <= toKey) {
          removeExtRef(extRef);
          continue;
        }
      }

      // (c) Named calendar (`X-WR-CALNAME`): remove active in-window events of THIS calendar that
      //     are no longer in the file at all (leaving other calendars completely untouched).
      if (
        calendarName &&
        item.meta?.calendarName === calendarName &&
        occDate &&
        occDate >= fromKey &&
        occDate <= toKey
      ) {
        removeExtRef(extRef);
      }
    }
  });

  return {
    connector: "ics",
    created,
    updated,
    skipped,
    removed,
    ...(unsupportedEvents.length > 0 ? { unsupportedEvents } : {}),
    totalProcessed: parsed.length,
    batchId: created + updated + removed > 0 ? batchId : null,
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
    const targetSpaceId = input.spaceId && core.getSpace(input.spaceId) ? input.spaceId : null;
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
          spaceId: targetSpaceId,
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
          spaceId: targetSpaceId,
          type: targetSpaceId ? "task" : "intake",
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
        if (item.repeatRule !== null || hasOpenDescendantSubtasks(core, item.id)) continue;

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
      // Bound persisted map to the 500 most recent auto-completed refs while NEVER evicting
      // refs of currently open gh: items (so reopened/undone items are never re-completed).
      const openGhRefs = new Set(
        core
          .listActiveExternalItemsByPrefix("sense", "gh:")
          .filter(
            (item) =>
              Boolean(item.externalRef) &&
              !(item.spaceId && item.statusId && getCanceledIds(item.spaceId).has(item.statusId)),
          )
          .map((item) => item.externalRef as string),
      );
      const pinned: Array<[string, string]> = [];
      const evictable: Array<[string, string]> = [];
      for (const entry of Object.entries(autoCompletedMap)) {
        if (openGhRefs.has(entry[0])) {
          pinned.push(entry);
        } else {
          evictable.push(entry);
        }
      }
      evictable.sort((a, b) => (a[1] > b[1] ? -1 : 1));
      core.setAppStateJson(
        GH_AUTO_COMPLETED_STATE_KEY,
        Object.fromEntries([...pinned, ...evictable.slice(0, 500)]),
      );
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
