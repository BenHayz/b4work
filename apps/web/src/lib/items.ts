import type { Item, SpaceWithMeta, Status } from "@b4work/contracts";
import { isOpenGroup } from "@b4work/contracts/statuses";

type StatusLike = Pick<Status, "id" | "group">;
type ItemStatusRef = Pick<Item, "statusId"> & { spaceId?: string | null };
type ItemOpenFields = Pick<Item, "completedAt" | "archivedAt" | "statusId"> & {
  spaceId?: string | null;
};

/** Statuses of the item's Space, a Space entry, or all Spaces from bootstrap. */
export type ItemStatusContext =
  | readonly StatusLike[]
  | Pick<SpaceWithMeta, "statuses">
  | readonly Pick<SpaceWithMeta, "space" | "statuses">[]
  | null
  | undefined;

function findItemStatus(item: ItemStatusRef, context: ItemStatusContext): StatusLike | undefined {
  if (!item.statusId || !context) return undefined;
  if (!Array.isArray(context)) {
    return (context as Pick<SpaceWithMeta, "statuses">).statuses.find(
      (st) => st.id === item.statusId,
    );
  }
  if (context.length === 0) return undefined;
  const first = context[0];
  if (first && "statuses" in first) {
    const spaces = context as readonly Pick<SpaceWithMeta, "space" | "statuses">[];
    const spaceStatuses = item.spaceId
      ? spaces.find(({ space }) => space.id === item.spaceId)?.statuses
      : undefined;
    if (spaceStatuses) {
      return spaceStatuses.find((st) => st.id === item.statusId);
    }
    for (const entry of spaces) {
      const match = entry.statuses.find((st) => st.id === item.statusId);
      if (match) return match;
    }
    return undefined;
  }
  return (context as readonly StatusLike[]).find((st) => st.id === item.statusId);
}

/** Whether an item is in a canceled status of its Space. */
export function isCanceledItem(item: ItemStatusRef, context: ItemStatusContext): boolean {
  return findItemStatus(item, context)?.group === "canceled";
}

/**
 * Whether an item is still open (not completed, not archived, and not in a done or canceled
 * status). Matches `isClosed` on the server (`packages/core/src/agentActivity.ts`).
 */
export function isItemOpen(item: ItemOpenFields, context: ItemStatusContext): boolean {
  if (item.completedAt !== null || item.archivedAt !== null) return false;
  const status = findItemStatus(item, context);
  return status ? isOpenGroup(status.group) : true;
}
