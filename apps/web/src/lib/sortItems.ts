import type { Item, Status, TableSortKey } from "@b4work/contracts";
import { PRIORITIES } from "./priority.ts";
import { waitingOnChoices } from "./waitingOn.ts";

export interface ItemSort {
  key: TableSortKey | "updatedAt";
  ascending: boolean;
}

const PRIORITY_ORDER = PRIORITIES.map((priority) => priority.value);
const WAITING_ORDER = waitingOnChoices(true).map((who) => who.value);

function sortValue(
  item: Item,
  key: ItemSort["key"],
  statusIds: readonly string[],
): string | number | null {
  switch (key) {
    case "title":
      return null;
    case "status": {
      const idx = statusIds.indexOf(item.statusId ?? "");
      return idx === -1 ? null : idx;
    }
    case "priority":
      return PRIORITY_ORDER.indexOf(item.priority);
    case "waitingOn":
      return WAITING_ORDER.indexOf(item.waitingOn ?? "none");
    case "scheduledFor":
      return item.scheduledFor;
    case "dueAt":
      return item.dueAt;
    case "updatedAt":
      return item.updatedAt;
  }
}

/** Items that are the same in what they are sorted by go by title. Those without a date come last. */
export function sortItems(
  items: readonly Item[],
  sort: ItemSort,
  statuses: readonly Status[] = [],
): Item[] {
  const statusIds = statuses.map((status) => status.id);
  const direction = sort.ascending ? 1 : -1;
  return items
    .map((item) => ({ item, value: sortValue(item, sort.key, statusIds) }))
    .sort((a, b) => {
      if (a.value !== b.value) {
        if (a.value === null) return 1;
        if (b.value === null) return -1;
        return (a.value < b.value ? -1 : 1) * direction;
      }
      const byTitle = a.item.title.localeCompare(b.item.title);
      return sort.key === "title" ? byTitle * direction : byTitle;
    })
    .map(({ item }) => item);
}
