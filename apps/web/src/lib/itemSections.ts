import type {
  CreateItemInput,
  CycleWithProgress,
  Item,
  SpaceWithMeta,
  Status,
} from "@b4work/contracts";
import { multiDaySpanOf, shiftDateKey } from "@b4work/contracts/date";
import { dueDatesOf } from "@b4work/contracts/itemFilters";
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

export interface ClosedStatuses {
  doneStatusIds?: ReadonlySet<string>;
  canceledStatusIds?: ReadonlySet<string>;
}

export function closedStatusesOf(statuses: readonly Status[]): ClosedStatuses {
  return {
    doneStatusIds: new Set(statuses.filter((st) => st.group === "done").map((st) => st.id)),
    canceledStatusIds: new Set(statuses.filter((st) => st.group === "canceled").map((st) => st.id)),
  };
}

function isDoneItem(item: Item, closed?: ClosedStatuses): boolean {
  return item.completedAt !== null || Boolean(closed?.doneStatusIds?.has(item.statusId ?? ""));
}

function isCanceledItem(item: Item, closed?: ClosedStatuses): boolean {
  return !isDoneItem(item, closed) && Boolean(closed?.canceledStatusIds?.has(item.statusId ?? ""));
}

function isClosedItem(item: Item, closed?: ClosedStatuses): boolean {
  return isDoneItem(item, closed) || isCanceledItem(item, closed);
}

const COLOR = {
  late: "#fe9a00",
  now: "#346bf1",
  next: "#38bdf8",
  later: "#10b981",
  done: "#10b981",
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

export function byPriority(closed?: ClosedStatuses): SectionRule[] {
  return [
    ...PRIORITIES.map(({ value, label, color }) => ({
      key: `priority:${value}`,
      label,
      color,
      newItem: { priority: value },
      matches: (item: Item) => !isClosedItem(item, closed) && item.priority === value,
    })),
    {
      key: "priority:done",
      label: "Done",
      color: COLOR.done,
      startsCollapsed: true,
      matches: (item) => isDoneItem(item, closed),
    },
    {
      key: "priority:canceled",
      label: "Canceled",
      color: COLOR.none,
      startsCollapsed: true,
      matches: () => true,
    },
  ];
}

export function byWaitingOn(closed?: ClosedStatuses): SectionRule[] {
  return [
    ...waitingOnChoices(true).map(({ value, label, color }) => ({
      key: `waiting:${value}`,
      label,
      color,
      newItem: { waitingOn: value === "none" ? null : value },
      matches: (item: Item) => !isClosedItem(item, closed) && (item.waitingOn ?? "none") === value,
    })),
    {
      key: "waiting:done",
      label: "Done",
      color: COLOR.done,
      startsCollapsed: true,
      matches: (item) => isDoneItem(item, closed),
    },
    {
      key: "waiting:canceled",
      label: "Canceled",
      color: COLOR.none,
      startsCollapsed: true,
      matches: () => true,
    },
  ];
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

export function bySchedule(todayKey: string, closed?: ClosedStatuses): SectionRule[] {
  const tomorrowKey = shiftDateKey(todayKey, 1);
  const effectiveEnd = (item: Item) => multiDaySpanOf(item)?.endDate ?? item.scheduledFor;
  return [
    {
      key: "schedule:earlier",
      label: "From earlier",
      color: COLOR.late,
      matches: (item) => {
        const end = effectiveEnd(item);
        return (
          !isClosedItem(item, closed) &&
          item.scheduledFor !== null &&
          end !== null &&
          end < todayKey
        );
      },
    },
    {
      key: "schedule:today",
      label: "Today",
      color: COLOR.now,
      newItem: { scheduledFor: todayKey },
      showsEmpty: true,
      matches: (item) => {
        const end = effectiveEnd(item);
        return (
          !isClosedItem(item, closed) &&
          item.scheduledFor !== null &&
          end !== null &&
          item.scheduledFor <= todayKey &&
          end >= todayKey
        );
      },
    },
    {
      key: "schedule:tomorrow",
      label: "Tomorrow",
      color: COLOR.next,
      newItem: { scheduledFor: tomorrowKey },
      matches: (item) => !isClosedItem(item, closed) && item.scheduledFor === tomorrowKey,
    },
    {
      key: "schedule:upcoming",
      label: "Upcoming",
      color: COLOR.later,
      matches: (item) =>
        !isClosedItem(item, closed) &&
        item.scheduledFor !== null &&
        item.scheduledFor > tomorrowKey,
    },
    {
      key: "schedule:none",
      label: "Not scheduled",
      color: COLOR.none,
      newItem: { scheduledFor: null },
      matches: (item) => !isClosedItem(item, closed) && item.scheduledFor === null,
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

export function byCycle(
  cycles: readonly CycleWithProgress[],
  closed?: ClosedStatuses,
): SectionRule[] {
  return [
    ...cycles.map(({ cycle }) => ({
      key: `cycle:${cycle.id}`,
      label: cycle.name,
      color:
        cycle.status === "overdue"
          ? COLOR.late
          : cycle.status === "active"
            ? COLOR.now
            : cycle.status === "upcoming"
              ? COLOR.next
              : COLOR.none,
      ...(cycle.status === "active" || cycle.status === "upcoming"
        ? { newItem: { cycleId: cycle.id } }
        : {}),
      matches: (item: Item) => !isClosedItem(item, closed) && item.cycleId === cycle.id,
    })),
    {
      key: "cycle:none",
      label: "No cycle",
      color: COLOR.none,
      newItem: { cycleId: null },
      matches: (item) => !isClosedItem(item, closed),
    },
    {
      key: "cycle:done",
      label: "Done",
      color: COLOR.done,
      startsCollapsed: true,
      matches: (item) => isDoneItem(item, closed),
    },
    {
      key: "cycle:canceled",
      label: "Canceled",
      color: COLOR.none,
      startsCollapsed: true,
      matches: () => true,
    },
  ];
}

export function byDueDate(todayKey: string, closed?: ClosedStatuses): SectionRule[] {
  const nextWeekKey = dueDatesOf("next_7d", todayKey).dueBefore ?? shiftDateKey(todayKey, 6);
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
      matches: (item) => !isClosedItem(item, closed) && isDue(item, (key) => key < todayKey),
    },
    {
      key: "due:today",
      label: "Due today",
      color: COLOR.now,
      matches: (item) => !isClosedItem(item, closed) && isDue(item, (key) => key === todayKey),
    },
    {
      key: "due:week",
      label: "Due in the next 7 days",
      color: COLOR.next,
      matches: (item) =>
        !isClosedItem(item, closed) && isDue(item, (key) => key > todayKey && key <= nextWeekKey),
    },
    {
      key: "due:later",
      label: "Due later",
      color: COLOR.later,
      matches: (item) => !isClosedItem(item, closed) && isDue(item, (key) => key > nextWeekKey),
    },
    {
      key: "due:none",
      label: "No due date",
      color: COLOR.none,
      matches: (item) => !isClosedItem(item, closed) && dueKey(item) === null,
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
