import type { CreateItemInput, Item, SpaceWithMeta, Status } from "@b4work/contracts";
import { shiftDateKey } from "@b4work/contracts/date";
import { parseWaitingNote } from "@b4work/contracts/waiting";
import { PRIORITIES } from "./priority.ts";
import { waitingOnChoices } from "./waitingOn.ts";

/** The items under one heading of a list. */
export interface ItemSection {
  key: string;
  label: string;
  color: string;
  items: Item[];
  /** What an item gets that is added here. Without it, nothing can be added. */
  newItem?: Partial<CreateItemInput>;
  /** Shows without items too, because it is a step of the work in this Space. */
  showsEmpty?: boolean;
  /** What is over only takes up room, until someone looks for it. */
  startsCollapsed?: boolean;
}

/** An item goes into the first section that it matches. */
export type SectionRule = Omit<ItemSection, "items"> & { matches: (item: Item) => boolean };

const COLOR = {
  late: "#fe9a00",
  now: "#346bf1",
  next: "#38bdf8",
  later: "#10b981",
  none: "#737373",
} as const;

export function splitIntoSections(
  items: readonly Item[],
  rules: readonly SectionRule[],
): ItemSection[] {
  const sections = rules.map(({ matches: _, ...section }) => ({ ...section, items: [] as Item[] }));
  for (const item of items) {
    sections[rules.findIndex((rule) => rule.matches(item))]?.items.push(item);
  }
  return sections;
}

export function byStatus(statuses: readonly Status[]): SectionRule[] {
  return [
    ...statuses.map((status) => ({
      key: status.id,
      label: status.name,
      color: status.color,
      newItem: { statusId: status.id },
      showsEmpty: true,
      startsCollapsed: status.group === "done" || status.group === "canceled",
      matches: (item: Item) => item.statusId === status.id,
    })),
    { key: "no-status", label: "No status", color: COLOR.none, matches: () => true },
  ];
}

export function bySpace(spaces: readonly SpaceWithMeta[]): SectionRule[] {
  return [
    ...spaces
      .map(({ space }) => ({
        key: space.id,
        label: space.name,
        color: space.color,
        matches: (item: Item) => item.spaceId === space.id,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    { key: "no-space", label: "No Space", color: COLOR.none, matches: () => true },
  ];
}

export function byPriority(): SectionRule[] {
  return PRIORITIES.map(({ value, label, color }) => ({
    key: `priority:${value}`,
    label,
    color,
    newItem: { priority: value },
    matches: (item) => item.priority === value,
  }));
}

export function byWaitingOn(): SectionRule[] {
  return waitingOnChoices(true).map(({ value, label, color }) => ({
    key: `waiting:${value}`,
    label,
    color,
    newItem: { waitingOn: value === "none" ? null : value },
    matches: (item) => (item.waitingOn ?? "none") === value,
  }));
}

export function byPerson(items: readonly Item[]): SectionRule[] {
  const canonicalByKey = new Map<string, string>();
  for (const item of items) {
    const { person } = parseWaitingNote(item.waitingNote);
    if (!person) continue;
    const key = person.toLowerCase();
    if (!canonicalByKey.has(key)) canonicalByKey.set(key, person);
  }
  const personKeyOf = (item: Item): string | null => {
    const { person, detail } = parseWaitingNote(item.waitingNote);
    if (person) return person.toLowerCase();
    if (detail && canonicalByKey.has(detail.toLowerCase())) return detail.toLowerCase();
    return null;
  };
  const people = [...canonicalByKey.entries()].sort(([, a], [, b]) => a.localeCompare(b));
  return [
    ...people.map(([key, label]) => ({
      key: `person:${key}`,
      label,
      color: "#06b6d4",
      matches: (item: Item) => personKeyOf(item) === key,
    })),
    { key: "person:none", label: "Without a name", color: COLOR.none, matches: () => true },
  ];
}

export function bySchedule(todayKey: string): SectionRule[] {
  const tomorrowKey = shiftDateKey(todayKey, 1);
  return [
    {
      key: "schedule:earlier",
      label: "From earlier",
      color: COLOR.late,
      matches: (item) =>
        item.scheduledFor !== null && item.scheduledFor < todayKey && !item.completedAt,
    },
    {
      key: "schedule:today",
      label: "Today",
      color: COLOR.now,
      newItem: { scheduledFor: todayKey },
      matches: (item) => item.scheduledFor === todayKey,
    },
    {
      key: "schedule:tomorrow",
      label: "Tomorrow",
      color: COLOR.next,
      newItem: { scheduledFor: tomorrowKey },
      matches: (item) => item.scheduledFor === tomorrowKey,
    },
    {
      key: "schedule:upcoming",
      label: "Upcoming",
      color: COLOR.later,
      matches: (item) => item.scheduledFor !== null && item.scheduledFor > tomorrowKey,
    },
    {
      key: "schedule:none",
      label: "Not scheduled",
      color: COLOR.none,
      newItem: { scheduledFor: null },
      matches: (item) => item.scheduledFor === null,
    },
    {
      key: "schedule:done",
      label: "Done earlier",
      color: COLOR.none,
      startsCollapsed: true,
      matches: () => true,
    },
  ];
}

export function byDueDate(todayKey: string): SectionRule[] {
  const nextWeekKey = shiftDateKey(todayKey, 7);
  /** The due date, with or without a time. */
  const dueKey = (item: Item) => item.dueAt?.slice(0, 10) ?? null;
  const isDue = (item: Item, matches: (dateKey: string) => boolean) => {
    const key = dueKey(item);
    return key !== null && matches(key);
  };
  return [
    {
      key: "due:past",
      label: "Overdue",
      color: COLOR.late,
      matches: (item) => !item.completedAt && isDue(item, (key) => key < todayKey),
    },
    {
      key: "due:today",
      label: "Due today",
      color: COLOR.now,
      matches: (item) => isDue(item, (key) => key === todayKey),
    },
    {
      key: "due:week",
      label: "Due in the next 7 days",
      color: COLOR.next,
      matches: (item) => isDue(item, (key) => key > todayKey && key <= nextWeekKey),
    },
    {
      key: "due:later",
      label: "Due later",
      color: COLOR.later,
      matches: (item) => isDue(item, (key) => key > nextWeekKey),
    },
    {
      key: "due:none",
      label: "No due date",
      color: COLOR.none,
      matches: (item) => dueKey(item) === null,
    },
    {
      key: "due:done",
      label: "Done earlier",
      color: COLOR.none,
      startsCollapsed: true,
      matches: () => true,
    },
  ];
}
