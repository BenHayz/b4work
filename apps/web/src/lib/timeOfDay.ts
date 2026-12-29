import type { DaySlot, Item } from "@b4work/contracts";
import {
  daySlotForStartTime,
  readItemStartTime,
  startTimeToMinutes,
} from "@b4work/contracts/schedule";

/** A part of the day, or "any" for what has no time. */
export type TimeOfDay = DaySlot | "any";

/** In the order of the day. */
export const TIMES_OF_DAY: ReadonlyArray<{ value: TimeOfDay; label: string }> = [
  { value: "morning", label: "Morning" },
  { value: "afternoon", label: "Afternoon" },
  { value: "evening", label: "Evening" },
  { value: "any", label: "Any time" },
];

/** What an item stores for it. */
export const toDaySlot = (time: TimeOfDay): DaySlot | null => (time === "any" ? null : time);

/** Whether an item came from an imported calendar connector (whose clock time comes from the calendar). */
export function isCalendarEvent(item: Pick<Item, "meta" | "externalRef">): boolean {
  return (
    (typeof item.meta.connector === "string" && item.meta.connector.toLowerCase() === "ics") ||
    (typeof item.externalRef === "string" && item.externalRef.toLowerCase().startsWith("ics:"))
  );
}

/** An item's canonical local 24-hour clock time (such as `"14:30"`), or `null`. */
export function startTimeOf({ meta }: Pick<Item, "meta">): string | null {
  return readItemStartTime(meta);
}

/** Where an item belongs in the day. A timed item is there by itself, unless someone moved it. */
export function timeOfDay(item: Pick<Item, "daySlot" | "meta">): TimeOfDay {
  if (item.daySlot) return item.daySlot;
  const startTime = startTimeOf(item);
  if (!startTime) return "any";
  return daySlotForStartTime(startTime);
}

/** Stable chronological comparator for items within a time-of-day slot (untimed first, then by clock time). */
export function compareByStartTime(a: Pick<Item, "meta">, b: Pick<Item, "meta">): number {
  const aTime = startTimeOf(a);
  const bTime = startTimeOf(b);
  const aRank = aTime ? startTimeToMinutes(aTime) + 1 : 0;
  const bRank = bTime ? startTimeToMinutes(bTime) + 1 : 0;
  return aRank - bRank;
}

/** What someone can choose from. A timed calendar event can go back to its clock time. */
export function timeChoices(item: Pick<Item, "meta" | "externalRef">) {
  const startTime = isCalendarEvent(item) ? startTimeOf(item) : null;
  return TIMES_OF_DAY.map(({ value, label }) => ({
    value,
    label: value === "any" && startTime ? `At ${startTime}` : label,
  }));
}

/** A time in a sentence, after "for": "the morning", "any time" or "10:30". */
export function timeInWords(time: TimeOfDay, item?: Pick<Item, "meta" | "externalRef">): string {
  if (time !== "any") return `the ${time}`;
  return (item && isCalendarEvent(item) && startTimeOf(item)) || "any time";
}
