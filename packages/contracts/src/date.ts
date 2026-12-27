/**
 * Returns the local calendar date as YYYY-MM-DD (never UTC).
 */
export function getLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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
  const local = new Date(year, month - 1, day, 12, 0, 0);
  local.setDate(local.getDate() + deltaDays);
  return getLocalDateKey(local);
}

/** Whole calendar days from `fromDateKey` to `toDateKey` (positive when `toDateKey` is later). */
export function diffDateKeys(fromDateKey: string, toDateKey: string): number {
  const [y1, m1, d1] = fromDateKey.split("-").map(Number);
  const [y2, m2, d2] = toDateKey.split("-").map(Number);
  if (!y1 || !m1 || !d1 || !y2 || !m2 || !d2) return 0;
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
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
  const local = new Date(year, month - 1, day, 12, 0, 0);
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

/** "45m", "1h" or "1h 15m". */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (hours === 0) return `${rest}m`;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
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
export function formatHumanDateKey(dateKey: string): string {
  const parts = dateKey.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return dateKey;
  const local = new Date(year, month - 1, day);
  return local.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(year === new Date().getFullYear() ? {} : { year: "numeric" }),
  });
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
