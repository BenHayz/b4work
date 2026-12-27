import type { Item } from "@b4work/contracts";
import { keepPreviousData, type QueryClient, useQuery } from "@tanstack/react-query";
import { api, type ListItemsParams } from "../../lib/api.ts";
import { queryKeys } from "../../lib/queryKeys.ts";

/** The most that the server sends at once. */
const PAGE_SIZE = 500;

interface LoadedItems {
  items: Item[];
  activeBlockerCounts: Record<string, number>;
}

/** All of them: a day that leaves something out without saying so would be worse than a slow one. */
async function listAll(params: ListItemsParams): Promise<LoadedItems> {
  // An item that moved between two requests can be on two pages
  const itemById = new Map<string, Item>();
  const activeBlockerCounts: Record<string, number> = {};
  let offset = 0;
  for (;;) {
    const page = await api.listItems({ ...params, limit: PAGE_SIZE, offset });
    offset += page.items.length;
    for (const item of page.items) itemById.set(item.id, item);
    Object.assign(activeBlockerCounts, page.activeBlockerCounts);
    if (!page.hasMore || page.items.length === 0) {
      return { items: [...itemById.values()], activeBlockerCounts };
    }
  }
}

/**
 * What is planned or due in a time, and everything that repeats. Without a `spaceId` in all Spaces,
 * and with `null` in none. What was there before shows until the answer comes, so filter it.
 */
export function useCalendarItems(
  spaceId: string | null | undefined,
  { from, to }: { from: string; to: string },
) {
  const place = spaceId === undefined ? "all" : (spaceId ?? "none");
  const placed = useQuery({
    queryKey: queryKeys.calendarDays(place, from, to),
    queryFn: () => listAll({ spaceId, scheduledFrom: from, scheduledTo: to }),
    placeholderData: keepPreviousData,
  });
  const repeating = useQuery({
    queryKey: queryKeys.calendarRepeating(place),
    queryFn: () => listAll({ spaceId, repeating: true, includeCompleted: false }),
    placeholderData: keepPreviousData,
  });
  const failed = [placed, repeating].find(({ isError }) => isError);
  return {
    items: placed.data?.items ?? NOTHING,
    repeating: repeating.data?.items ?? NOTHING,
    activeBlockerCounts: {
      ...repeating.data?.activeBlockerCounts,
      ...placed.data?.activeBlockerCounts,
    },
    /** Whether this is all of it, and not what was there before. */
    isLoaded: placed.isSuccess && !placed.isPlaceholderData,
    retry: failed ? () => void failed.refetch() : null,
  };
}

const NOTHING: Item[] = [];

/** Lets an item show that gets a day in a moment. Until then, it isn't on any day. */
export function addToCalendar(queryClient: QueryClient, item: Item): void {
  queryClient.setQueriesData<LoadedItems>({ queryKey: queryKeys.calendarDaysPrefix }, (loaded) =>
    !loaded || loaded.items.some(({ id }) => id === item.id)
      ? loaded
      : { ...loaded, items: [...loaded.items, item] },
  );
}
