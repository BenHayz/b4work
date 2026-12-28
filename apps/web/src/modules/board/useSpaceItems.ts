import type { CycleWithProgress } from "@b4work/contracts";
import { useMemo, useRef } from "react";
import { useTodayDateKey } from "../../lib/date.ts";
import { queryKeys } from "../../lib/queryKeys.ts";
import { useItemPages } from "../../lib/useItemPages.ts";
import { useSettled } from "../../lib/useSettled.ts";
import {
  includesSubtasks,
  matchesFilters,
  type SpaceFilters,
  type SpaceSort,
  toListParams,
} from "./spaceFilters.ts";

/** The items of a Space that match its filters. */
export function useSpaceItems(
  spaceId: string,
  filters: SpaceFilters,
  enabled: boolean,
  closedStatusIds?: ReadonlySet<string>,
  sort?: SpaceSort,
  options?: { allowSubtasks?: boolean; cycles?: readonly CycleWithProgress[] },
) {
  const allowSubtasks = options?.allowSubtasks ?? false;
  const cycles = options?.cycles;
  const todayKey = useTodayDateKey();
  const typedText = filters.filterText.trim();
  const settledText = useSettled(typedText);
  const filterText = typedText && settledText;
  const queryIncludesSubtasks = allowSubtasks && includesSubtasks({ ...filters, filterText });
  const wantsSubtasks = allowSubtasks && includesSubtasks(filters);
  const activeCycleIds = useMemo(
    () =>
      cycles
        ? new Set(
            cycles.filter(({ cycle }) => cycle.status === "active").map(({ cycle }) => cycle.id),
          )
        : undefined,
    [cycles],
  );
  const validCycleIds = useMemo(
    () => (cycles ? new Set(cycles.map(({ cycle }) => cycle.id)) : undefined),
    [cycles],
  );
  const params = useMemo(
    () => ({
      ...toListParams({ ...filters, filterText }, todayKey),
      spaceId,
      topLevelOnly: !queryIncludesSubtasks,
      ...(sort
        ? { sortBy: sort.key, sortDir: (sort.ascending ? "asc" : "desc") as "asc" | "desc" }
        : { openFirst: true, includeCounts: true, date: todayKey }),
    }),
    [filters, filterText, todayKey, spaceId, sort, queryIncludesSubtasks],
  );
  const found = useItemPages({ queryKey: queryKeys.spaceItems(spaceId), params, enabled });

  // While the answer for other filters is on its way, the last one stays on screen
  const lastFound = useRef(found);
  if (found.isLoaded) lastFound.current = found;
  const shown = lastFound.current;
  const items = useMemo(
    () =>
      shown.items.filter(
        (item) =>
          (wantsSubtasks || item.parentId === null) &&
          matchesFilters(item, filters, {
            todayKey,
            closedStatusIds,
            activeBlockerCounts: shown.activeBlockerCounts,
            activeCycleIds,
            validCycleIds,
          }),
      ),
    [
      shown.items,
      shown.activeBlockerCounts,
      filters,
      todayKey,
      closedStatusIds,
      wantsSubtasks,
      activeCycleIds,
      validCycleIds,
    ],
  );
  const isCurrent = found.isLoaded && filterText === typedText;
  const remaining = isCurrent ? found.remaining : 0;

  return {
    ...found,
    items,
    groupCounts: isCurrent && remaining > 0 ? found.groupCounts : undefined,
    subtaskCounts: shown.subtaskCounts,
    activeBlockerCounts: shown.activeBlockerCounts,
    activeBlockingCounts: shown.activeBlockingCounts,
    isLoaded: shown.isLoaded,
    /** How many match, with those that are not loaded yet. */
    count: items.length + remaining,
    remaining,
  };
}
