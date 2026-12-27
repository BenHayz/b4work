import type { Item } from "@b4work/contracts";
import { queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { queryKeys } from "./queryKeys.ts";

/** An item that a text mentions by its ID or ID prefix. */
export function mentionedItemQuery(id: string) {
  const idPrefix = id.toLowerCase();
  return queryOptions({
    queryKey: queryKeys.mentionedItem(idPrefix),
    queryFn: () =>
      api.listItems({ idPrefix, includeCompleted: true, includeArchived: true, limit: 1 }),
    select: ({ items }) => items[0] ?? null,
  });
}

/**
 * What a mention chip shows.
 * - Live item: `"Item"` when the surrounding line already contains the title, else the live title.
 * - Loading: embedded title (unless already on the line), else `"Item"`.
 * - Deleted / missing item: `"<Embedded title> (deleted)"` when known, else `"Deleted item"`.
 */
export function mentionLabel(
  item: Item | null | undefined,
  line: string,
  embeddedLabel?: string | null,
): string {
  const fallback = embeddedLabel?.trim() || null;
  if (item === null) return fallback ? `${fallback} (deleted)` : "Deleted item";
  if (!item) return fallback && !line.includes(fallback) ? fallback : "Item";
  return line.includes(item.title) ? "Item" : item.title;
}
