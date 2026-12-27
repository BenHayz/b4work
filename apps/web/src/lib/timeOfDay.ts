import type { DaySlot, Item } from "@b4work/contracts";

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

/** When an event from a calendar starts, such as "10:30". */
export function startTimeOf({ meta }: Pick<Item, "meta">): string | null {
  const { startTime } = meta;
  return typeof startTime === "string" && /^\d{1,2}:\d{2}$/.test(startTime) ? startTime : null;
}

/** Where an item belongs in the day. An event is there by itself, unless someone moved it. */
export function timeOfDay(item: Pick<Item, "daySlot" | "meta">): TimeOfDay {
  if (item.daySlot) return item.daySlot;
  const hour = Number.parseInt(startTimeOf(item) ?? "", 10);
  if (Number.isNaN(hour)) return "any";
  return hour < 12 ? "morning" : hour < 17 ? "afternoon" : "evening";
}

/** What someone can choose from. An event always has a time, so it can only go back to that one. */
export function timeChoices(item: Pick<Item, "meta">) {
  const startTime = startTimeOf(item);
  return TIMES_OF_DAY.map(({ value, label }) => ({
    value,
    label: value === "any" && startTime ? `At ${startTime}` : label,
  }));
}

/** A time in a sentence, after "for": "the morning", "any time" or "10:30". */
export function timeInWords(time: TimeOfDay, item?: Pick<Item, "meta">): string {
  if (time !== "any") return `the ${time}`;
  return (item && startTimeOf(item)) ?? "any time";
}
