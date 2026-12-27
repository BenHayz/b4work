import { getLocalDateKey } from "./date.ts";
import { diffDateKeys } from "./recurrence.ts";

export interface ParsedWaitingNote {
  person: string | null;
  detail: string;
}

/**
 * Matches a leading person name before a colon followed by whitespace or end-of-line,
 * without matching URLs (`https://...`, `mailto:...`) or clock times (`10:30`).
 */
const WAITING_PERSON_RE = /^([^:\n]{1,80}):(?:\s+(.*)|\s*)$/;

/**
 * Splits a waiting note like `"Mr. Kim: sends the numbers"` into `{ person: "Mr. Kim", detail: "sends the numbers" }`.
 * A plain note without a `<person>: ...` prefix returns `{ person: null, detail: trimmed }`.
 */
export function parseWaitingNote(note: string | null | undefined): ParsedWaitingNote {
  const trimmed = note?.trim() ?? "";
  if (!trimmed) return { person: null, detail: "" };
  const match = WAITING_PERSON_RE.exec(trimmed);
  if (match) {
    const person = (match[1] ?? "").trim();
    const detail = (match[2] ?? "").trim();
    if (person) return { person, detail };
  }
  return { person: null, detail: trimmed };
}

/**
 * Formats an optional person name and detail into a single `waitingNote` string:
 * `"Mr. Kim: sends the numbers"`, `"Mr. Kim"`, `"sends the numbers"`, or `null`.
 */
export function formatWaitingNote(
  person: string | null | undefined,
  detail: string | null | undefined,
): string | null {
  const cleanPerson = (person ?? "").trim().replace(/:+$/, "").trim();
  const cleanDetail = (detail ?? "").trim();
  if (cleanPerson && cleanDetail) return `${cleanPerson}: ${cleanDetail}`;
  if (cleanPerson) return cleanPerson;
  if (cleanDetail) return cleanDetail;
  return null;
}

/**
 * Describes how long an item has been waiting relative to `todayKey`:
 * `"since today"`, `"for 1 day"`, or `"for N days"`.
 */
export function formatWaitingDuration(
  sinceIso: string | null | undefined,
  todayKey: string,
): string | null {
  if (!sinceIso) return null;
  const moment = new Date(sinceIso);
  if (Number.isNaN(moment.getTime())) return null;
  const days = diffDateKeys(getLocalDateKey(moment), todayKey);
  if (days <= 0) return "since today";
  if (days === 1) return "for 1 day";
  return `for ${days} days`;
}

/**
 * Collects distinct person names from `waitingNote` values (using `<person>: ...`),
 * deduplicated case-insensitively and sorted alphabetically.
 */
export function extractWaitingPeople(notes: Iterable<string | null | undefined>): string[] {
  const byKey = new Map<string, string>();
  for (const note of notes) {
    const { person } = parseWaitingNote(note);
    if (!person) continue;
    const key = person.toLowerCase();
    if (!byKey.has(key)) byKey.set(key, person);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}
