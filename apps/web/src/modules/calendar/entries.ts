import type { BootstrapActiveCycle, Item } from "@b4work/contracts";
import { diffDateKeys, multiDaySpanOf, shiftDateKey } from "@b4work/contracts/date";
import { comingDates } from "@b4work/contracts/recurrence";
import { startTimeToMinutes } from "@b4work/contracts/schedule";
import { type DayEffort, effortFromItems } from "../../lib/dayEffort.ts";
import { startTimeOf, TIMES_OF_DAY, timeOfDay } from "../../lib/timeOfDay.ts";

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
  /** Set on each day of a multi-day imported event (1-based day out of total days). */
  span?: { day: number; total: number };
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
    const span = multiDaySpanOf(item);
    if (day && span) {
      const start = span.startDate < time.from ? time.from : span.startDate;
      const end = span.endDate > time.to ? time.to : span.endDate;
      for (let cursor = start; cursor <= end; cursor = shiftDateKey(cursor, 1)) {
        const dayNum = diffDateKeys(span.startDate, cursor) + 1;
        add({
          ...entry,
          key: cursor === span.startDate ? `planned:${item.id}` : `planned:${item.id}:${cursor}`,
          kind: "planned",
          dateKey: cursor,
          isDue: cursor === dueDay,
          span: { day: dayNum, total: span.totalDays },
        });
      }
    } else if (day) {
      const isDue = day === dueDay;
      add({ ...entry, key: `planned:${item.id}`, kind: "planned", dateKey: day, isDue });
    }
    const dueCoveredByPlan =
      dueDay !== undefined &&
      day !== null &&
      (span ? dueDay >= span.startDate && dueDay <= span.endDate : dueDay === day);
    // What is done isn't due any more, but it stays where someone marked it as done
    if (dueDay && !dueCoveredByPlan && !(closed && day)) {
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

function timeRank({ item, span }: Entry): number {
  if (span && span.day > 1) return 0;
  const part = TIMES_OF_DAY.findIndex(({ value }) => value === timeOfDay(item));
  const start = startTimeOf(item);
  const mins = start ? startTimeToMinutes(start) + 1 : 0;
  return part * (24 * 60 + 2) + mins;
}

/** Whether an entry counts toward the effort total of its day (planned, or unscheduled & due). */
function countsTowardEffort(entry: Entry): boolean {
  if (entry.isClosed) return false;
  if (entry.kind === "planned") return true;
  return entry.kind === "due" && entry.item.scheduledFor === null;
}

/** Total estimated minutes and unestimated count for open planned and unscheduled-due items. */
export function effortOfEntries(entries: readonly Entry[]): DayEffort {
  return effortFromItems(entries.filter(countsTowardEffort).map(({ item }) => item));
}

/** How long everything takes that is planned or due (without another planned day) and still to do. */
export function minutesToDo(entries: readonly Entry[]): number {
  return effortOfEntries(entries).minutes;
}

/**
 * Effort total a day would have if `dragged` were dropped onto `dateKey`.
 * Deduplicates by item ID so dropping an unscheduled due item onto its own due day never doubles it.
 */
export function previewDayEffort(
  entries: readonly Entry[],
  dateKey: string,
  dragged: { entry: Entry } | { item: Item } | null,
): DayEffort {
  const baseItems = entries.filter(countsTowardEffort).map(({ item }) => item);
  if (!dragged) return effortFromItems(baseItems);
  if ("item" in dragged) {
    if (dragged.item.completedAt !== null) return effortFromItems(baseItems);
    return effortFromItems([...baseItems, dragged.item]);
  }
  const { entry } = dragged;
  if (entry.isClosed || entry.kind === "coming" || entry.dateKey === dateKey) {
    return effortFromItems(baseItems);
  }
  if (entry.kind === "planned" || (entry.kind === "due" && entry.item.scheduledFor === null)) {
    return effortFromItems([...baseItems, entry.item]);
  }
  return effortFromItems(baseItems);
}

/** One cycle's horizontal slice across a single calendar week (1-based columns 1..7). */
export interface CycleWeekSegment {
  cycle: BootstrapActiveCycle;
  startCol: number;
  endCol: number;
  startsThisWeek: boolean;
  endsThisWeek: boolean;
}

/** Packs cycles overlapping a Monday–Sunday week into non-overlapping horizontal lanes. */
export function packCyclesForWeek(
  cycles: readonly BootstrapActiveCycle[],
  week: readonly string[],
): CycleWeekSegment[][] {
  const firstDay = week[0];
  const lastDay = week[week.length - 1];
  if (!firstDay || !lastDay || cycles.length === 0) return [];

  const segments: CycleWeekSegment[] = [];
  for (const cycle of cycles) {
    if (cycle.startDate > lastDay || cycle.endDate < firstDay) continue;
    const clampedStart = cycle.startDate < firstDay ? firstDay : cycle.startDate;
    const clampedEnd = cycle.endDate > lastDay ? lastDay : cycle.endDate;
    const startCol = Math.max(1, diffDateKeys(firstDay, clampedStart) + 1);
    const endCol = Math.min(week.length, diffDateKeys(firstDay, clampedEnd) + 1);
    if (endCol < startCol) continue;
    segments.push({
      cycle,
      startCol,
      endCol,
      startsThisWeek: cycle.startDate >= firstDay,
      endsThisWeek: cycle.endDate <= lastDay,
    });
  }

  segments.sort(
    (a, b) =>
      a.startCol - b.startCol ||
      b.endCol - a.endCol ||
      a.cycle.name.localeCompare(b.cycle.name) ||
      a.cycle.id.localeCompare(b.cycle.id),
  );

  const lanes: CycleWeekSegment[][] = [];
  for (const seg of segments) {
    const lane = lanes.find((existing) => {
      const last = existing[existing.length - 1];
      return !last || last.endCol < seg.startCol;
    });
    if (lane) lane.push(seg);
    else lanes.push([seg]);
  }
  return lanes;
}
