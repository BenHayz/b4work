import type { Item, SpaceWithMeta } from "@b4work/contracts";
import { type RequestFields, readRequestFields } from "@b4work/contracts/requests";

/** The fields that hold an item's request dates, or null when it repeats in the usual way. */
export function getRequestFields(
  item: Item,
  entry: SpaceWithMeta | null | undefined,
): RequestFields | null {
  if (item.repeatRule?.frequency !== "monthly" || !entry) return null;
  const fieldsOn = entry.modules.some(
    (m) => m.manifest.id === "custom_fields" && m.effectiveEnabled,
  );
  return fieldsOn ? readRequestFields(entry.space.settings, entry.fieldDefinitions) : null;
}

/**
 * Whether an item that repeats can go on to its next day without being done. A request can't: its
 * next one is dated from an arrival.
 */
export function canSkip(item: Item, entry: SpaceWithMeta | null | undefined): boolean {
  return item.repeatRule !== null && !item.completedAt && !getRequestFields(item, entry);
}
