import {
  dayInWords,
  formatHumanDateKey,
  getLocalDateKey,
  isValidIanaTimeZone,
  nextMondayDateKey,
  shiftDateKey,
} from "@b4work/contracts/date";
import { useSyncExternalStore } from "react";

export { dayInWords, formatHumanDateKey, getLocalDateKey, nextMondayDateKey };

/** The browser's IANA time zone (such as "America/New_York"), or null if unavailable. */
export function getBrowserTimeZone(): string | null {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === "string" && isValidIanaTimeZone(tz) ? tz.trim() : null;
  } catch {
    return null;
  }
}

/** A day as people say it: "Today", or "Tue, Dec 22". */
export function formatDay(moment: Date): string {
  const dateKey = getLocalDateKey(moment);
  const todayKey = getLocalDateKey();
  if (dateKey === todayKey) return "Today";
  if (dateKey === shiftDateKey(todayKey, -1)) return "Yesterday";
  return formatHumanDateKey(dateKey);
}

/** "Dec 22", or "Dec 22, 2025" when `todayKey` is given and in another year. */
export function formatMonthDay(dateKey: string, todayKey?: string): string {
  const year = Number(dateKey.slice(0, 4));
  const currentYear = todayKey ? Number(todayKey.slice(0, 4)) : 0;
  return new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(year && currentYear && year !== currentYear ? { year: "numeric" } : {}),
  });
}

/** Extracts the local calendar date (YYYY-MM-DD) from an ISO timestamp or plain YYYY-MM-DD key. */
export function localDateKeyFromTimestamp(iso: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return null;
  return getLocalDateKey(moment);
}

/** "Dec 25" in the same year as today, or "Dec 25, 2025" in another year. */
export function formatSinceDate(dateKey: string, todayKey: string): string {
  const year = Number(dateKey.slice(0, 4));
  const currentYear = Number(todayKey.slice(0, 4));
  return new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(year && currentYear && year !== currentYear ? { year: "numeric" } : {}),
  });
}

/** "December 12" in the same year as today, or "December 12, 2025" in another year. */
export function formatLongMonthDay(dateKey: string, todayKey: string): string {
  const year = Number(dateKey.slice(0, 4));
  const currentYear = Number(todayKey.slice(0, 4));
  return new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, {
    month: "long",
    day: "numeric",
    ...(year && currentYear && year !== currentYear ? { year: "numeric" } : {}),
  });
}

/** "Done today", "Done yesterday", "Done Feb 12", or "Done Feb 12, 2025" in another year. */
export function formatDoneDate(iso: string, todayKey: string): string | null {
  const dateKey = localDateKeyFromTimestamp(iso);
  if (!dateKey) return null;
  if (dateKey === todayKey) return "Done today";
  if (dateKey === shiftDateKey(todayKey, -1)) return "Done yesterday";
  return `Done ${formatSinceDate(dateKey, todayKey)}`;
}

/** Tooltip for a completion timestamp: full local moment if timed, or human date if date-only. */
export function formatDoneTooltip(iso: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return formatHumanDateKey(iso);
  const moment = new Date(iso);
  if (Number.isNaN(moment.getTime())) return undefined;
  return formatMoment(iso);
}

/** "T" for a Tuesday. */
export function weekdayLetter(dateKey: string): string {
  return new Date(`${dateKey}T12:00`).toLocaleDateString(undefined, { weekday: "narrow" });
}

/** "9:12 AM", or "09:12" where people write it that way. */
export function formatTime(moment: Date, options?: { seconds?: boolean }): string {
  return moment.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    ...(options?.seconds ? { second: "2-digit" } : {}),
  });
}

/** Accessible default description for a pasted screenshot, e.g. "Screenshot from Dec 25, 7:52 PM". */
export function defaultScreenshotDescription(moment: Date = new Date()): string {
  const day = moment
    .toLocaleDateString("en-US", { month: "short", day: "numeric" })
    .replace(/\s+/g, " ");
  const time = moment
    .toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    .replace(/\s+/g, " ");
  return `Screenshot from ${day}, ${time}`;
}

/** "Today, 9:12 AM", or "Tue, Dec 22, 2:05 PM". */
export function formatMoment(iso: string, options?: { seconds?: boolean }): string {
  const moment = new Date(iso);
  return `${formatDay(moment)}, ${formatTime(moment, options)}`;
}

/** "9:12 AM" today, and the day otherwise. */
export function shortMoment(iso: string): string {
  const moment = new Date(iso);
  return getLocalDateKey(moment) === getLocalDateKey() ? formatTime(moment) : formatDay(moment);
}

/** When something happened, in a sentence: "today at 9:12 AM", or "on Tue, Dec 22". */
export function momentInWords(iso: string): string {
  const moment = new Date(iso);
  const dateKey = getLocalDateKey(moment);
  const todayKey = getLocalDateKey();
  const day = dayInWords(dateKey, todayKey);
  return dateKey >= shiftDateKey(todayKey, -1) ? `${day} at ${formatTime(moment)}` : `on ${day}`;
}

const LOOK_EVERY_MS = 10_000;
/** Nobody stops for longer than this in the middle of a sentence. */
const TYPING_PAUSE_MS = 60_000;

/** What the whole page takes for today, so that it changes everywhere at once. */
let todayKey = getLocalDateKey();
let typedAt = 0;
let dayTimer: ReturnType<typeof setInterval> | undefined;
const dayWatchers = new Set<() => void>();

function rememberTyping(): void {
  typedAt = Date.now();
}

/** Goes on to the next day, unless someone is typing: the new day would close their daily log. */
function lookForNextDay(): void {
  if (Math.abs(Date.now() - typedAt) < TYPING_PAUSE_MS) return;
  const dateKey = getLocalDateKey();
  if (dateKey === todayKey) return;
  todayKey = dateKey;
  for (const tell of [...dayWatchers]) tell();
}

function watchDay(tell: () => void): () => void {
  if (dayWatchers.size === 0) {
    todayKey = getLocalDateKey();
    // One long timer would stand still while the computer sleeps, and be hours late
    dayTimer = setInterval(lookForNextDay, LOOK_EVERY_MS);
    document.addEventListener("visibilitychange", lookForNextDay);
    document.addEventListener("input", rememberTyping, true);
  }
  dayWatchers.add(tell);
  return () => {
    dayWatchers.delete(tell);
    if (dayWatchers.size > 0) return;
    clearInterval(dayTimer);
    document.removeEventListener("visibilitychange", lookForNextDay);
    document.removeEventListener("input", rememberTyping, true);
  };
}

const watchedDay = () => (dayWatchers.size > 0 ? todayKey : getLocalDateKey());

/** Today, such as "2026-12-22". A page that stays open goes on to the next day by itself. */
export function useTodayDateKey(): string {
  return useSyncExternalStore(watchDay, watchedDay);
}
