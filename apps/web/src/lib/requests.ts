import type { Item, SpaceWithMeta } from "@b4work/contracts";
import { nextOccurrenceForItem } from "@b4work/contracts/recurrence";
import { type RequestFields, readRequestFields } from "@b4work/contracts/requests";

/** The fields that hold an item's request dates, or null when it repeats in the usual way. */
export function getRequestFields(
  item: Item,
  entry: SpaceWithMeta | null | undefined,
): RequestFields | null {
  if (
    item.repeatRule?.frequency !== "monthly" ||
    item.repeatRule.monthWeekday !== undefined ||
    item.repeatRule.monthLastDay === true ||
    !entry
  ) {
    return null;
  }
  const fieldsOn = entry.modules.some(
    (m) => m.manifest.id === "custom_fields" && m.effectiveEnabled,
  );
  return fieldsOn ? readRequestFields(entry.space.settings, entry.fieldDefinitions) : null;
}

/** Whether an item is in a canceled status of its Space. */
export function isCanceledItem(
  item: Pick<Item, "statusId">,
  entry: SpaceWithMeta | null | undefined,
): boolean {
  if (!item.statusId || !entry) return false;
  return entry.statuses.find((st) => st.id === item.statusId)?.group === "canceled";
}

/**
 * Whether an item that repeats can go on to its next day without being done. Closed items
 * (completed, archived, or canceled), requests, and items past their repeat end date can't.
 */
export function canSkip(
  item: Item,
  entry: SpaceWithMeta | null | undefined,
  todayKey?: string,
): boolean {
  if (
    item.repeatRule === null ||
    item.completedAt !== null ||
    item.archivedAt !== null ||
    isCanceledItem(item, entry) ||
    getRequestFields(item, entry)
  ) {
    return false;
  }
  if (todayKey) {
    return (
      nextOccurrenceForItem({ ...item, repeatRule: item.repeatRule }, todayKey, "skip").dateKey !==
      null
    );
  }
  return true;
}
