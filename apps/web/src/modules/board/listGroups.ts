import type { CycleWithProgress, Item, Status } from "@b4work/contracts";
import {
  byCycle,
  byPriority,
  bySchedule,
  byStatus,
  byWaitingOn,
  closedStatusesOf,
  type ItemSection,
  splitIntoSections,
} from "../../lib/itemSections.ts";

export const LIST_GROUPINGS = {
  status: "Status",
  priority: "Priority",
  waitingOn: "Waiting on",
  schedule: "Schedule",
  cycle: "Cycle",
} as const;

export type ListGrouping = keyof typeof LIST_GROUPINGS;

export function groupItems(
  items: readonly Item[],
  grouping: ListGrouping,
  statuses: readonly Status[],
  todayKey: string,
  cycles: readonly CycleWithProgress[] = [],
): ItemSection[] {
  const closed = closedStatusesOf(statuses);
  const rules = {
    status: () => byStatus(statuses),
    priority: () => byPriority(closed),
    waitingOn: () => byWaitingOn(closed),
    schedule: () => bySchedule(todayKey, closed),
    cycle: () => byCycle(cycles, closed),
  };
  return splitIntoSections(items, rules[grouping]());
}
