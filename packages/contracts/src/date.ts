/**
 * Returns the local calendar date as YYYY-MM-DD (never UTC).
 */
export function getLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const yearStr = year >= 0 ? String(year).padStart(4, "0") : String(year);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${yearStr}-${month}-${day}`;
}

export const MIN_DATE_KEY_YEAR = 1900;
export const MAX_DATE_KEY_YEAR = 2100;
export const MIN_DATE_KEY = "1900-01-01";
export const MAX_DATE_KEY = "2100-12-31";

const CALENDAR_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Whether `value` is a valid YYYY-MM-DD calendar date within 1900-01-01..2100-12-31. */
export function isValidCalendarDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !CALENDAR_DATE_KEY_RE.test(value)) return false;
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(5, 7));
  const d = Number(value.slice(8, 10));
  if (y < MIN_DATE_KEY_YEAR || y > MAX_DATE_KEY_YEAR || m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export interface NormalizedDueAt {
  dueAt: string;
  hadTimeOfDay: boolean;
}

export const INVALID_DUE_DATE_MESSAGE = "Invalid due date. Use YYYY-MM-DD, such as 2026-12-30.";

function formatValidCalendarDateKey(year: number, month: number, day: number): string | null {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < MIN_DATE_KEY_YEAR ||
    year > MAX_DATE_KEY_YEAR ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Normalizes any accepted due-date input into B4Work's canonical day-only format
 * (`YYYY-MM-DDT23:59:59.000Z`), returning `null` when malformed or an impossible calendar date.
 *
 * - Plain date (`2026-12-30`): kept as written (`hadTimeOfDay: false`).
 * - Canonical B4Work due date (`2026-12-30T23:59:59.000Z` / `2026-12-30T23:59:59Z`): kept as-is (`hadTimeOfDay: false`).
 * - Explicit UTC timestamp (`Z` / `UTC`, other than canonical): converted to this computer's local calendar day (`hadTimeOfDay: true`).
 * - Timestamp with an explicit numeric offset (`-08:00`, `+05:30`, `+00:00`, `+0000`): keeps the written calendar day (`hadTimeOfDay: true`).
 * - Timestamp without a time zone (`2026-12-30 17:00`, `2026-12-30T17:00:00`): keeps the written calendar day (`hadTimeOfDay: true`).
 */
export function normalizeDueAtToDayIso(raw: string): NormalizedDueAt | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const plainDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (plainDate) {
    const dk = formatValidCalendarDateKey(
      Number(plainDate[1]),
      Number(plainDate[2]),
      Number(plainDate[3]),
    );
    return dk ? { dueAt: `${dk}T23:59:59.000Z`, hadTimeOfDay: false } : null;
  }

  const canonicalDue = /^(\d{4})-(\d{2})-(\d{2})[Tt]23:59:59(?:\.000)?[Zz]$/.exec(trimmed);
  if (canonicalDue) {
    const dk = formatValidCalendarDateKey(
      Number(canonicalDue[1]),
      Number(canonicalDue[2]),
      Number(canonicalDue[3]),
    );
    return dk ? { dueAt: `${dk}T23:59:59.000Z`, hadTimeOfDay: false } : null;
  }

  const dtMatch =
    /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2})|\s+(\d{1,2})):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:\s*(Z|UTC|([+-])(\d{2}):?(\d{2})))?$/i.exec(
      trimmed,
    );
  if (!dtMatch) return null;

  const dk = formatValidCalendarDateKey(Number(dtMatch[1]), Number(dtMatch[2]), Number(dtMatch[3]));
  if (!dk) return null;

  const hour = Number(dtMatch[4] ?? dtMatch[5]);
  const minute = Number(dtMatch[6]);
  const second = dtMatch[7] !== undefined ? Number(dtMatch[7]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const hh = String(hour).padStart(2, "0");
  const mm = String(minute).padStart(2, "0");
  const ss = String(second).padStart(2, "0");
  const frac = dtMatch[8] ? `.${dtMatch[8].slice(0, 3).padEnd(3, "0")}` : "";
  const rawTz = dtMatch[9]?.toUpperCase();

  if (rawTz === "Z" || rawTz === "UTC") {
    const dt = new Date(`${dk}T${hh}:${mm}:${ss}${frac}Z`);
    if (Number.isNaN(dt.getTime())) return null;
    return { dueAt: `${getLocalDateKey(dt)}T23:59:59.000Z`, hadTimeOfDay: true };
  }

  if (rawTz) {
    const sign = dtMatch[10];
    const offH = Number(dtMatch[11]);
    const offM = Number(dtMatch[12]);
    if (offH > 14 || offM > 59 || (offH === 14 && offM > 0)) return null;
    const ms = Date.parse(`${dk}T${hh}:${mm}:${ss}${frac}${sign}${dtMatch[11]}:${dtMatch[12]}`);
    if (!Number.isFinite(ms)) return null;
    return { dueAt: `${dk}T23:59:59.000Z`, hadTimeOfDay: true };
  }

  return { dueAt: `${dk}T23:59:59.000Z`, hadTimeOfDay: true };
}

/** "2026-12-24 17:02" on the clock of this computer. */
export function getLocalTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${getLocalDateKey(date)} ${hours}:${minutes}`;
}

/**
 * Shifts a YYYY-MM-DD calendar date by deltaDays using local noon to avoid DST boundary drift.
 */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const local = new Date(2000, 0, 1, 12, 0, 0);
  local.setFullYear(year, month - 1, day);
  local.setDate(local.getDate() + deltaDays);
  return getLocalDateKey(local);
}

function utcCalendarMs(year: number, month: number, day: number): number {
  const dt = new Date(0);
  dt.setUTCFullYear(year, month - 1, day);
  return dt.getTime();
}

/** Whole calendar days from `fromDateKey` to `toDateKey` (positive when `toDateKey` is later). */
export function diffDateKeys(fromDateKey: string, toDateKey: string): number {
  const [y1, m1, d1] = fromDateKey.split("-").map(Number);
  const [y2, m2, d2] = toDateKey.split("-").map(Number);
  if (!y1 || !m1 || !d1 || !y2 || !m2 || !d2) return 0;
  return Math.round((utcCalendarMs(y2, m2, d2) - utcCalendarMs(y1, m1, d1)) / 86_400_000);
}

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_MULTI_DAY_SPAN = 366;

export interface MultiDaySpan {
  startDate: string;
  endDate: string;
  totalDays: number;
}

/**
 * Multi-day inclusive date span for an imported calendar event (`scheduledFor` .. `meta.endDate`),
 * or `null` when the item is single-day or has no valid later end date.
 */
export function multiDaySpanOf(item: {
  scheduledFor: string | null;
  meta?: Record<string, unknown> | null;
}): MultiDaySpan | null {
  const start = item.scheduledFor;
  const rawEnd = item.meta?.endDate;
  if (
    typeof start !== "string" ||
    typeof rawEnd !== "string" ||
    !DATE_KEY_PATTERN.test(start) ||
    !DATE_KEY_PATTERN.test(rawEnd) ||
    rawEnd <= start
  ) {
    return null;
  }
  const totalDays = diffDateKeys(start, rawEnd) + 1;
  if (totalDays < 2 || totalDays > MAX_MULTI_DAY_SPAN) return null;
  return { startDate: start, endDate: rawEnd, totalDays };
}

/** 1-based day index (`day` of `total`) when `dateKey` falls inside a multi-day event span. */
export function multiDayPositionOn(
  item: { scheduledFor: string | null; meta?: Record<string, unknown> | null },
  dateKey: string,
): { day: number; total: number } | null {
  const span = multiDaySpanOf(item);
  if (!span || dateKey < span.startDate || dateKey > span.endDate) return null;
  return { day: diffDateKeys(span.startDate, dateKey) + 1, total: span.totalDays };
}

/** Formats `"Trip to the coast (day 2 of 5)"` for a day inside a multi-day span. */
export function formatMultiDayTitle(
  title: string,
  span: { day: number; total: number } | null | undefined,
): string {
  return span && span.total > 1 ? `${title} (day ${span.day} of ${span.total})` : title;
}

/**
 * Shifts a YYYY-MM-DD calendar date by deltaMonths, clamping the day to the target month's length
 * (e.g. Jan 31 + 1 month -> Feb 28).
 */
export function shiftDateKeyMonths(dateKey: string, deltaMonths: number): string {
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth1 = (((totalMonths % 12) + 12) % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth1, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth1).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;
}

/**
 * Returns the next local Monday strictly after `todayKey` (Sun -> +1d, Mon -> +7d, ..., Sat -> +2d).
 */
export function nextMondayDateKey(todayKey: string): string {
  const parts = todayKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return todayKey;
  const local = new Date(2000, 0, 1, 12, 0, 0);
  local.setFullYear(year, month - 1, day);
  const delta = (1 - local.getDay() + 7) % 7 || 7;
  return shiftDateKey(todayKey, delta);
}

/** The first day of the week that this day is in. */
export function mondayOf(dateKey: string): string {
  return shiftDateKey(nextMondayDateKey(dateKey), -7);
}

/**
 * Returns the last `days` calendar date keys ending at `endDateKey` (inclusive), oldest first.
 */
export function recentDateKeys(endDateKey: string, days: number): string[] {
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    out.push(shiftDateKey(endDateKey, -i));
  }
  return out;
}

/** One work day in minutes (8 hours). */
export const WORK_DAY_MINUTES = 480;
/** One work week in minutes (5 work days = 40 hours). */
export const WORK_WEEK_MINUTES = 2400;
/** Maximum allowed item effort estimate in minutes (10 work weeks = 400 hours). */
export const MAX_ESTIMATED_MINUTES = 24_000;

/** "45m", "1h" or "1h 15m". */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** Plain-word duration: "45 min", "1 hr", "1 hr 30 min", "2 hr". */
export function formatPlainDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} hr` : `${hours} hr ${rest} min`;
}

/** "Dec 14 – 27" or "Nov 30 – Dec 13", with the years when they are not obvious. */
export function formatDateRange(from: string, to: string): string {
  const first = new Date(`${from}T12:00`);
  const last = new Date(`${to}T12:00`);
  const thisYear = new Date().getFullYear();
  const isNear = first.getFullYear() === thisYear || last.getFullYear() === thisYear;
  const format = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(isNear ? {} : { year: "numeric" }),
  });
  // `formatRange` adds the years when there are two, also for a few weeks over New Year
  const isOverNewYear = first.getFullYear() !== last.getFullYear() && to < shiftDateKey(from, 365);
  return isNear && isOverNewYear
    ? `${format.format(first)} – ${format.format(last)}`
    : format.formatRange(first, last);
}

/** A day in a sentence: "today", "tomorrow", or "Fri, Dec 25". */
export function dayInWords(dateKey: string, todayKey: string): string {
  if (dateKey === todayKey) return "today";
  if (dateKey === shiftDateKey(todayKey, 1)) return "tomorrow";
  if (dateKey === shiftDateKey(todayKey, -1)) return "yesterday";
  return formatHumanDateKey(dateKey);
}

/** "Wed, Dec 23", with the year when it is another one than now. */
export function formatHumanDateKey(dateKey: string, todayKey?: string): string {
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const local = new Date(year, month - 1, day);
  const currentYear = todayKey ? Number(todayKey.slice(0, 4)) : new Date().getFullYear();
  return local.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(year === currentYear ? {} : { year: "numeric" }),
  });
}

/** "Today, 9:12 AM", "Yesterday, 2:05 PM", or "Thu, Dec 24, 2:04 PM" in local time. */
export function formatLocalMoment(iso: string, options?: { seconds?: boolean }): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return iso;
  const dateKey = getLocalDateKey(moment);
  const todayKey = getLocalDateKey();
  const day =
    dateKey === todayKey
      ? "Today"
      : dateKey === shiftDateKey(todayKey, -1)
        ? "Yesterday"
        : formatHumanDateKey(dateKey);
  const time = moment.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    ...(options?.seconds ? { second: "2-digit" } : {}),
  });
  return `${day}, ${time}`;
}

function formatLocalClockTime(moment: Date): string {
  return moment.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function formatShortMonthDay(moment: Date, now: Date): string {
  return moment.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(moment.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/**
 * Formats when a silent agent was last heard of: `"Fri, 10:25 PM"` within a week, or
 * `"Fri, Dec 25, 10:25 PM"` (with year if different) once older.
 */
export function formatSilentSince(iso: string, now: Date = new Date()): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return iso;
  const days = diffDateKeys(getLocalDateKey(moment), getLocalDateKey(now));
  const time = formatLocalClockTime(moment);
  if (days >= 0 && days < 7) {
    const weekday = moment.toLocaleDateString(undefined, { weekday: "short" });
    return `${weekday}, ${time}`;
  }
  const day = moment.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(moment.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${day}, ${time}`;
}

/**
 * Value after `"since "` in an agent row: `"10:25 AM"` today, `"yesterday"`, `"Friday"` within a
 * week, or `"Dec 25"` (with year when different) once older.
 */
export function formatSinceLabel(iso: string, now: Date = new Date()): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return iso;
  const days = diffDateKeys(getLocalDateKey(moment), getLocalDateKey(now));
  if (days === 0) return formatLocalClockTime(moment);
  if (days === 1) return "yesterday";
  if (days >= 2 && days < 7) {
    return moment.toLocaleDateString(undefined, { weekday: "long" });
  }
  return formatShortMonthDay(moment, now);
}

/**
 * Value after `"last sign "` in an agent row: `"just now"`, `"10 minutes ago"`, `"2 hours ago"`,
 * `"yesterday"`, `"3 days ago"`, or `"Dec 25"` once a week or more old.
 */
export function formatLastSignLabel(iso: string, now: Date = new Date()): string {
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return iso;
  const diffMs = now.getTime() - moment.getTime();
  if (diffMs < 60_000) return "just now";
  if (diffMs < 60 * 60_000) {
    const minutes = Math.floor(diffMs / 60_000);
    return `${minutes === 1 ? "1 minute" : `${minutes} minutes`} ago`;
  }
  if (diffMs < 24 * 60 * 60_000) {
    const hours = Math.floor(diffMs / (60 * 60_000));
    return `${hours === 1 ? "1 hour" : `${hours} hours`} ago`;
  }
  const days = diffDateKeys(getLocalDateKey(moment), getLocalDateKey(now));
  if (days <= 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return formatShortMonthDay(moment, now);
}

const MAX_IANA_TIMEZONE_LEN = 100;
const IANA_TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

/**
 * Validates an IANA time zone identifier (such as "America/New_York" or "Europe/Lisbon") and
 * returns its canonical Intl identifier, or null when malformed or unknown.
 * Rejects numeric offsets ("+05:30", "+0500"), POSIX rules ("EST5EDT,M3.2.0"), and path segments.
 */
export function canonicalizeIanaTimeZone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_IANA_TIMEZONE_LEN) return null;
  if (!IANA_TIMEZONE_RE.test(trimmed)) return null;
  try {
    const resolved = new Intl.DateTimeFormat(undefined, { timeZone: trimmed }).resolvedOptions()
      .timeZone;
    return resolved && IANA_TIMEZONE_RE.test(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/** Whether `value` is a valid IANA time zone identifier. */
export function isValidIanaTimeZone(value: string): boolean {
  return canonicalizeIanaTimeZone(value) !== null;
}

/**
 * Whether a valid IANA time zone is a generic UTC/GMT alias (such as "UTC", "Etc/UTC", or "GMT"),
 * which privacy-hardened browsers sometimes report in place of the host's real zone.
 */
export function isGenericUtcTimeZone(value: string): boolean {
  return canonicalizeIanaTimeZone(value) === "UTC";
}
