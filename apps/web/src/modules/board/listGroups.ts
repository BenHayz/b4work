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
  outline: "Outline",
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
  if (grouping === "outline") {
    return splitIntoSections(items, [
      {
        key: "outline:open",
        label: "Open",
        color: "#3b82f6",
        showsEmpty: true,
        matches: (item) =>
          item.completedAt === null &&
          !closed.doneStatusIds?.has(item.statusId ?? "") &&
          !closed.canceledStatusIds?.has(item.statusId ?? ""),
      },
      {
        key: "outline:done",
        label: "Done",
        color: "#10b981",
        startsCollapsed: true,
        matches: (item) =>
          item.completedAt !== null || Boolean(closed.doneStatusIds?.has(item.statusId ?? "")),
      },
      {
        key: "outline:canceled",
        label: "Canceled",
        color: "#737373",
        startsCollapsed: true,
        matches: () => true,
      },
    ]);
  }
  const rules = {
    status: () => byStatus(statuses),
    priority: () => byPriority(closed),
    waitingOn: () => byWaitingOn(closed),
    schedule: () => bySchedule(todayKey, closed),
    cycle: () => byCycle(cycles, closed),
  };
  return splitIntoSections(items, rules[grouping]());
}
