import type { Item, Status } from "@b4work/contracts";
import {
  type ItemSection,
  byPriority,
  bySchedule,
  byStatus,
  byWaitingOn,
  splitIntoSections,
} from "../../lib/itemSections.ts";

export const LIST_GROUPINGS = {
  status: "Status",
  priority: "Priority",
  waitingOn: "Waiting on",
  schedule: "Schedule",
} as const;

export type ListGrouping = keyof typeof LIST_GROUPINGS;

export function groupItems(
  items: readonly Item[],
  grouping: ListGrouping,
  statuses: readonly Status[],
  todayKey: string,
): ItemSection[] {
  const rules = {
    status: () => byStatus(statuses),
    priority: byPriority,
    waitingOn: byWaitingOn,
    schedule: () => bySchedule(todayKey),
  };
  return splitIntoSections(items, rules[grouping]());
}
