import type { Item } from "@b4work/contracts";
import { comingDates } from "@b4work/contracts/recurrence";
import { TIMES_OF_DAY, startTimeOf, timeOfDay } from "../../lib/timeOfDay.ts";

/** Why an item is on a day: it is planned or due then, or comes back once it is done. */
export type EntryKind = "planned" | "due" | "coming";

export interface Entry {
  /** Stays the same when it moves to another day. */
  key: string;
  item: Item;
  kind: EntryKind;
  dateKey: string;
  /** Also for an item that is planned for the day it is due. */
  isDue: boolean;
  /** Done or canceled. */
  isClosed: boolean;
}

/** What each day of a time has, in the order it shows in. */
export function entriesByDay(options: {
  items: readonly Item[];
  /** Those that can come back on another day. */
  repeating: readonly Item[];
  time: { from: string; to: string; todayKey: string };
  isClosed: (item: Item) => boolean;
}): Map<string, Entry[]> {
  const { items, repeating, time, isClosed } = options;
  const days = new Map<string, Entry[]>();
  const add = (entry: Entry) => {
    if (entry.dateKey < time.from || entry.dateKey > time.to) return;
    const day = days.get(entry.dateKey);
    if (day) day.push(entry);
    else days.set(entry.dateKey, [entry]);
  };
  for (const item of items) {
    const day = item.scheduledFor;
    const dueDay = item.dueAt?.slice(0, 10);
    const closed = isClosed(item);
    const entry = { item, isClosed: closed };
    if (day) {
      const isDue = day === dueDay;
      add({ ...entry, key: `planned:${item.id}`, kind: "planned", dateKey: day, isDue });
    }
    // What is done isn't due any more, but it stays where someone marked it as done
    if (dueDay && dueDay !== day && !(closed && day)) {
      add({ ...entry, key: `due:${item.id}`, kind: "due", dateKey: dueDay, isDue: true });
    }
  }
  for (const item of repeating) {
    if (isClosed(item)) continue;
    for (const dateKey of comingDates(item, time)) {
      const key = `coming:${item.id}:${dateKey}`;
      add({ item, key, kind: "coming", dateKey, isDue: false, isClosed: false });
    }
  }
  for (const [dateKey, entries] of days) days.set(dateKey, entries.sort(inOrderOfDay));
  return days;
}

/** What is due comes first, then what is planned, by time. What is done is out of the way. */
function inOrderOfDay(a: Entry, b: Entry): number {
  return rankOf(a) - rankOf(b) || (rankOf(a) === PLANNED ? timeRank(a) - timeRank(b) : 0);
}

const PLANNED = 1;

function rankOf({ kind, isDue, isClosed }: Entry): number {
  if (isClosed) return 3;
  if (kind === "coming") return 2;
  return isDue ? 0 : PLANNED;
}

function timeRank({ item }: Entry): number {
  const part = TIMES_OF_DAY.findIndex(({ value }) => value === timeOfDay(item));
  const [hours = 0, minutes = 0] = (startTimeOf(item) ?? "").split(":").map(Number);
  return part * 24 * 60 + hours * 60 + minutes;
}

/** How long everything takes that is planned for a day and still to do, as far as anyone guessed. */
export function minutesToDo(entries: readonly Entry[]): number {
  return entries.reduce(
    (sum, { item, kind, isClosed }) =>
      sum + (kind === "planned" && !isClosed ? (item.estimatedMinutes ?? 0) : 0),
    0,
  );
}
